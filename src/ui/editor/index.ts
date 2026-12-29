import beginningIconSvg from '../../assets/icons/beginning.svg?raw';
import copyEnvelopeIconSvg from '../../assets/icons/copy-envelope.svg?raw';
import copyIconSvg from '../../assets/icons/copy.svg?raw';
import endIconSvg from '../../assets/icons/end.svg?raw';
import eraseIconSvg from '../../assets/icons/erase.svg?raw';
import insertIconSvg from '../../assets/icons/insert.svg?raw';
import nextIconSvg from '../../assets/icons/next.svg?raw';
import appLicenseText from '../../../LICENSE?raw';
import lelandLicenseText from '../../assets/icons/notes/LICENSE-LELAND.txt?raw';
import pasteIconSvg from '../../assets/icons/paste.svg?raw';
import playIconSvg from '../../assets/icons/play.svg?raw';
import previousIconSvg from '../../assets/icons/previous.svg?raw';
import redoIconSvg from '../../assets/icons/redo.svg?raw';
import selectIconSvg from '../../assets/icons/select.svg?raw';
import undoIconSvg from '../../assets/icons/undo.svg?raw';
import type { ApuSynth } from '../../apu/index.ts';
import {
  CHANNEL_MODE_GAIN,
  NoteAuditioner,
  SongStore,
  computeMovedChannelNotes,
  computeResizedNotesMap,
  extractSelectedEnvelopes,
  insertSilenceInSong,
  mergeMonophonicNotes,
  type CopiedEnvelopes,
  type CopiedNote,
} from '../../editor/index.ts';
import { NTSC_FRAME_RATE } from '../../engine/index.ts';
import {
  DEFAULT_CHANNEL_BASE,
  detectTrailingLoopBaseAddress,
  findOutOfBoundsLoopPointers,
  findTrackAddressOverlaps,
  formatHexAddress,
  formatHexByte,
  loadHexTracks,
  parseHexAddress,
  parseHexBytes,
} from '../../memory/index.ts';
import {
  CHANNEL_PITCH_RANGE,
  DEFAULT_MP3_BITRATE_KBPS,
  DEFAULT_OGG_VBR_QUALITY,
  DEFAULT_WAV_FADEOUT_SECONDS,
  DEFAULT_WAV_FINITE_TAIL_SECONDS,
  DEFAULT_WAV_LOOP_COUNT,
  SongCompileError,
  classifyBarRelativeDuration,
  clearBaseRomFromLocalStorage,
  compileSong,
  createEmptySong,
  decompileTracks,
  deserializeSong,
  engineFrameToTimelineFrame,
  estimateMp3Bytes,
  estimateOggBytes,
  estimateWavExportTiming,
  findNearestBarLineFrame,
  formatPitchName,
  getBarSectionAtFrame,
  getSortedTempoDurations,
  getTempoAtFrame,
  getTempoDurations,
  isPitchInRange,
  isValidInsertFrame,
  loadBaseRomFromLocalStorage,
  patchFf1RomWithSong,
  renderSongToMp3,
  renderSongToOgg,
  renderSongToWav,
  saveBaseRomToLocalStorage,
  serializeSong,
  snapFrameToBarGrid,
  snapToValidDuration,
  stepDuration,
  stepToAdjacentBarLine,
  timelineFrameToEngineFrame,
  type ChannelMode,
  type CompiledSong,
  type Mp3BitrateKbps,
  type OggVbrQuality,
  type Song,
  type SongNote,
  type SquareChannelId,
  type StoredBaseRom,
  type WavExportOptions,
} from '../../model/index.ts';
import type { PlaybackTransport, TransportState } from '../../transport/index.ts';
import { CHANNELS, type ChannelId } from '../../types/index.ts';
import { saveExportFile } from '../file-save.ts';
import { mountTemplate } from '../template.ts';
import { APP_VERSION } from '../../version.ts';
import aboutHtml from './about.html?raw';
import templateHtml from './editor.html?raw';
import { createEnvelopeDialogController } from './envelope-dialog.ts';
import licensesHtml from './licenses.html?raw';
import { mountNoteValueIcon } from './note-icons.ts';
import { createPlaybackDialogController } from './playback-dialog.ts';
import {
  EVENT_ROW_HEIGHT,
  KEY_ROW_HEIGHT,
  ROLL_CONTENT_HEIGHT,
  RULER_HEIGHT,
  frameToX,
  pitchToRowY,
  renderEventsCanvas,
  renderKeyboardCanvas,
  renderPianoRollCanvas,
  rowYToPitch,
  xToFrame,
  type EventChipHit,
  type HoverInsertPreview,
  type RenderViewport,
  type SelectionMarquee,
} from './piano-roll-renderer.ts';

const RETURN_ON_PAUSE_STORAGE_KEY = 'magicallute:return-on-pause';
const EVENTS_DRAWER_STORAGE_KEY = 'magicallute:events-drawer-expanded';
const LENGTH_MODE_STORAGE_KEY = 'magicallute:length-display-mode';
const VOLUME_STORAGE_KEY = 'magicallute:master-volume';

type EditorTool = 'insert' | 'select' | 'erase';
type LengthDisplayMode = 'frames' | 'relative';

export interface EditorMountOptions {
  readonly store: SongStore;
  readonly transport: PlaybackTransport;
  readonly apu: ApuSynth;
}

type DragInteraction =
  | { readonly kind: 'none' }
  | { readonly kind: 'scrub-playhead' }
  | { readonly kind: 'pan'; readonly startClientX: number; readonly startClientY: number; readonly origScrollX: number; readonly origScrollY: number }
  | {
      readonly kind: 'insert-drag';
      readonly noteId: string;
      readonly startFrame: number;
      readonly pitch: number;
      readonly previewDuration: number;
      readonly startClientX: number;
      readonly hasDragged: boolean;
    }
  | {
      readonly kind: 'resize-note';
      readonly noteId: string;
      readonly startFrame: number;
      readonly originalDuration: number;
      readonly previewDuration: number;
      readonly targetIds: ReadonlySet<string>;
    }
  | {
      readonly kind: 'move-notes';
      readonly anchorFrame: number;
      readonly anchorPitch: number;
      readonly deltaFrames: number;
      readonly deltaPitch: number;
    }
  | { readonly kind: 'marquee'; readonly startFrame: number; readonly startPitch: number }
  | { readonly kind: 'erase-drag' };

/**
 * Converts a raw SVG icon using `currentColor` into a high-contrast CSS cursor
 * data-URI with explicit width/height and a dark outline so it stays visible
 * against the dark piano roll.
 */
function buildSvgCursor(
  rawSvg: string,
  hotspotX: number,
  hotspotY: number,
  fallback: string,
): string {
  const styled = rawSvg
    .replace('<svg ', '<svg width="22" height="22" ')
    .replaceAll('currentColor', '#f0f4ff')
    .replace('<path ', '<path stroke="#12141a" stroke-width="0.9" paint-order="stroke" ');
  return `url("data:image/svg+xml,${encodeURIComponent(styled)}") ${hotspotX} ${hotspotY}, ${fallback}`;
}

export function mountDawEditor(container: HTMLElement, options: EditorMountOptions): () => void {
  const { store, transport, apu } = options;
  const auditioner = new NoteAuditioner(apu);

  mountTemplate(container, templateHtml);

  // Query DOM elements
  const titleInput = container.querySelector<HTMLInputElement>('[data-song-title]')!;
  const newBtn = container.querySelector<HTMLButtonElement>('[data-action="new-song"]')!;
  const saveJsonBtn = container.querySelector<HTMLButtonElement>('[data-action="save-json"]')!;
  const loadJsonBtn = container.querySelector<HTMLButtonElement>('[data-action="load-json"]')!;
  const jsonFileInput = container.querySelector<HTMLInputElement>('[data-json-file-input]')!;
  const openImportHexBtn = container.querySelector<HTMLButtonElement>('[data-action="open-import-hex"]')!;
  const openExportHexBtn = container.querySelector<HTMLButtonElement>('[data-action="open-export-hex"]')!;
  const utilitiesDropdown = container.querySelector<HTMLElement>('[data-utilities-dropdown]')!;
  const utilitiesBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-utilities-menu"]')!;
  const utilitiesMenu = container.querySelector<HTMLElement>('[data-utilities-menu]')!;
  const utilityActionBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-utility-action]'),
  );
  const openHelpBtn = container.querySelector<HTMLButtonElement>('[data-action="open-help"]')!;
  const volumeSlider = container.querySelector<HTMLInputElement>('[data-volume-slider]')!;
  const volumeReadout = container.querySelector<HTMLElement>('[data-volume-readout]')!;

  const copyBtn = container.querySelector<HTMLButtonElement>('[data-action="copy"]')!;
  const copyEnvelopesBtn = container.querySelector<HTMLButtonElement>('[data-action="copy-envelopes"]')!;
  const pasteBtn = container.querySelector<HTMLButtonElement>('[data-action="paste"]')!;
  const undoBtn = container.querySelector<HTMLButtonElement>('[data-action="undo"]')!;
  const redoBtn = container.querySelector<HTMLButtonElement>('[data-action="redo"]')!;
  const barFromSelBtn = container.querySelector<HTMLButtonElement>('[data-action="bar-from-selection"]')!;
  const barFramesInput = container.querySelector<HTMLInputElement>('[data-bar-frames]')!;
  const barOffsetInput = container.querySelector<HTMLInputElement>('[data-bar-offset-frames]')!;
  const barSubdivisionsInput = container.querySelector<HTMLInputElement>('[data-bar-subdivisions]')!;
  const barBeatUnitSelect = container.querySelector<HTMLSelectElement>('[data-bar-beat-unit]')!;
  const zoomSlider = container.querySelector<HTMLInputElement>('[data-zoom-slider]')!;
  const zoomStepBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-zoom-step]'));
  const followCheck = container.querySelector<HTMLInputElement>('[data-follow-playhead]')!;

  const toolBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-tool]'));
  const lengthBtnsContainer = container.querySelector<HTMLElement>('[data-length-buttons]')!;
  const lengthModeToggleBtn = container.querySelector<HTMLButtonElement>(
    '[data-action="toggle-length-mode"]',
  )!;

  // Populate tool selector buttons with SVG icons from src/assets/icons/
  const toolIconMap: Record<EditorTool, string> = {
    insert: insertIconSvg,
    select: selectIconSvg,
    erase: eraseIconSvg,
  };
  for (const btn of toolBtns) {
    const tool = btn.dataset.tool as EditorTool;
    mountTemplate(btn, toolIconMap[tool]);
  }

  const seekStartBtn = container.querySelector<HTMLButtonElement>('[data-action="seek-start"]')!;
  const prevBarBtn = container.querySelector<HTMLButtonElement>('[data-action="prev-bar"]')!;
  const togglePlayBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-play"]')!;
  const nextBarBtn = container.querySelector<HTMLButtonElement>('[data-action="next-bar"]')!;
  const seekEndBtn = container.querySelector<HTMLButtonElement>('[data-action="seek-end"]')!;
  const playheadReadout = container.querySelector<HTMLElement>('[data-playhead-readout]')!;
  const speedSelect = container.querySelector<HTMLSelectElement>('[data-speed-select]')!;
  const returnOnPauseCheck = container.querySelector<HTMLInputElement>('[data-return-on-pause]')!;
  const toggleEventsRowBtn = container.querySelector<HTMLButtonElement>('[data-action="toggle-events-row"]')!;

  // Restore persisted master volume (quadratic gain curve so 70% ≈ 0.49 gain, 0% = silent, 100% = full)
  function applyMasterVolume(percent: number, persist = true): void {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    volumeSlider.value = String(clamped);
    volumeReadout.textContent = `${clamped}%`;
    const norm = clamped / 100;
    apu.setMasterGain(norm * norm);
    if (persist) {
      try {
        window.localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
      } catch {
        // Ignore storage errors.
      }
    }
  }

  let initialVolume = 70;
  try {
    const savedVol = window.localStorage.getItem(VOLUME_STORAGE_KEY);
    if (savedVol !== null) {
      const parsed = Number.parseInt(savedVol, 10);
      if (Number.isFinite(parsed)) initialVolume = parsed;
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
  applyMasterVolume(initialVolume, false);

  volumeSlider.addEventListener('input', () => {
    applyMasterVolume(Number.parseInt(volumeSlider.value, 10) || 0);
  });

  // Restore persisted "Return on Pause" preference
  try {
    returnOnPauseCheck.checked = window.localStorage.getItem(RETURN_ON_PAUSE_STORAGE_KEY) === '1';
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
  returnOnPauseCheck.addEventListener('change', () => {
    try {
      window.localStorage.setItem(
        RETURN_ON_PAUSE_STORAGE_KEY,
        returnOnPauseCheck.checked ? '1' : '0',
      );
    } catch {
      // Ignore storage errors.
    }
    redrawAll();
  });
  const eventsToolbarRow = container.querySelector<HTMLElement>('[data-events-toolbar-row]')!;
  const insertEventBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-insert-event]'),
  );

  // Mount SVG icons for Copy / Paste, Undo / Redo, and Transport controls
  mountTemplate(copyBtn, copyIconSvg);
  mountTemplate(copyEnvelopesBtn, copyEnvelopeIconSvg);
  mountTemplate(pasteBtn, pasteIconSvg);
  mountTemplate(undoBtn, undoIconSvg);
  mountTemplate(redoBtn, redoIconSvg);
  mountTemplate(seekStartBtn, beginningIconSvg);
  mountTemplate(prevBarBtn, previousIconSvg);
  mountTemplate(togglePlayBtn, playIconSvg);
  mountTemplate(nextBarBtn, nextIconSvg);
  mountTemplate(seekEndBtn, endIconSvg);

  const eventsCanvas = container.querySelector<HTMLCanvasElement>('[data-events-canvas]')!;
  const keyboardCanvas = container.querySelector<HTMLCanvasElement>('[data-keyboard-canvas]')!;
  const rollCanvas = container.querySelector<HTMLCanvasElement>('[data-roll-canvas]')!;
  const rollWrap = container.querySelector<HTMLElement>('[data-roll-wrap]')!;
  const hscrollContainer = container.querySelector<HTMLElement>('[data-hscroll-container]')!;
  const hscrollContent = container.querySelector<HTMLElement>('[data-hscroll-content]')!;

  // Bind custom insert & erase cursors directly from src/assets/icons/*.svg (select keeps default cursor)
  rollCanvas.style.setProperty(
    '--cursor-insert',
    buildSvgCursor(insertIconSvg, 3, 19, 'crosshair'),
  );
  rollCanvas.style.setProperty(
    '--cursor-erase',
    buildSvgCursor(eraseIconSvg, 3, 19, 'pointer'),
  );

  const statusEl = container.querySelector<HTMLElement>('[data-editor-status]')!;
  const cursorReadout = container.querySelector<HTMLElement>('[data-cursor-readout]')!;

  // Playback Event Dialog controller (Tempo BPM calculator + Infinite/Finite Loops)
  const playbackDialogEl = container.querySelector<HTMLDialogElement>('[data-playback-dialog]')!;
  const playbackDialog = createPlaybackDialogController(playbackDialogEl, store);

  // Dedicated Envelope Event Dialog controller (Sq1 / Sq2)
  const envelopeDialogEl = container.querySelector<HTMLDialogElement>('[data-envelope-dialog]')!;
  const envelopeDialog = createEnvelopeDialogController(
    envelopeDialogEl,
    store,
    auditioner,
    () => {
      if (transport.getState().status === 'playing') {
        transport.pause();
      }
    },
  );

  // Import Hex Dialog elements
  const importDialog = container.querySelector<HTMLDialogElement>('[data-import-hex-dialog]')!;
  const importForm = container.querySelector<HTMLFormElement>('[data-import-hex-form]')!;
  const impCancelBtn = container.querySelector<HTMLButtonElement>('[data-imp-cancel]')!;
  const impStatusEl = container.querySelector<HTMLElement>('[data-imp-status]')!;

  // Export Hex Dialog elements
  const exportDialog = container.querySelector<HTMLDialogElement>('[data-export-hex-dialog]')!;
  const expCloseBtn = container.querySelector<HTMLButtonElement>('[data-exp-close]')!;
  const expOptimizeCheck = exportDialog.querySelector<HTMLInputElement>('[data-exp-optimize]')!;
  const expStatusEl = container.querySelector<HTMLElement>('[data-exp-status]')!;
  const expWarningEl = exportDialog.querySelector<HTMLElement>('[data-exp-warning]')!;

  // Write to FF1 ROM Dialog elements
  const romDialog = container.querySelector<HTMLDialogElement>('[data-rom-dialog]')!;
  const romSavedInfoEl = romDialog.querySelector<HTMLElement>('[data-rom-saved-info]')!;
  const romFileInput = romDialog.querySelector<HTMLInputElement>('[data-rom-file-input]')!;
  const romPickBtn = romDialog.querySelector<HTMLButtonElement>('[data-rom-pick]')!;
  const romClearBtn = romDialog.querySelector<HTMLButtonElement>('[data-rom-clear]')!;
  const romStatusEl = romDialog.querySelector<HTMLElement>('[data-rom-status]')!;
  const romCancelBtn = romDialog.querySelector<HTMLButtonElement>('[data-rom-cancel]')!;
  const romDownloadBtn = romDialog.querySelector<HTMLButtonElement>('[data-rom-download]')!;
  let cachedBaseRom: StoredBaseRom | null = loadBaseRomFromLocalStorage();

  // About & Keyboard Shortcuts Dialog
  const helpDialog = container.querySelector<HTMLDialogElement>('[data-help-dialog]')!;
  const helpVersionEl = helpDialog.querySelector<HTMLElement>('[data-help-version]')!;
  const helpAboutEl = helpDialog.querySelector<HTMLElement>('[data-help-about]')!;
  const openLicensesBtn = helpDialog.querySelector<HTMLButtonElement>('[data-action="open-licenses"]')!;
  const helpCloseBtn = helpDialog.querySelector<HTMLButtonElement>('[data-help-close]')!;
  helpVersionEl.textContent = `build ${APP_VERSION}`;
  mountTemplate(helpAboutEl, aboutHtml);

  // Licences Dialog
  const licensesDialog = container.querySelector<HTMLDialogElement>('[data-licenses-dialog]')!;
  const licensesBodyEl = licensesDialog.querySelector<HTMLElement>('[data-licenses-body]')!;
  const licensesCloseBtn = licensesDialog.querySelector<HTMLButtonElement>('[data-licenses-close]')!;
  mountTemplate(licensesBodyEl, licensesHtml);
  const appLicenseEl = licensesBodyEl.querySelector<HTMLElement>('[data-app-license-text]');
  if (appLicenseEl) {
    appLicenseEl.textContent = appLicenseText.trim();
  }
  const lelandLicenseEl = licensesBodyEl.querySelector<HTMLElement>('[data-leland-license-text]');
  if (lelandLicenseEl) {
    lelandLicenseEl.textContent = lelandLicenseText.trim();
  }

  // Insert Silence Dialog
  const insertSilenceDialog = container.querySelector<HTMLDialogElement>('[data-insert-silence-dialog]')!;
  const insSilForm = insertSilenceDialog.querySelector<HTMLFormElement>('[data-ins-sil-form]')!;
  const insSilDescEl = insertSilenceDialog.querySelector<HTMLElement>('[data-ins-sil-desc]')!;
  const insSilAmountInput = insertSilenceDialog.querySelector<HTMLInputElement>('[data-ins-sil-amount]')!;
  const insSilUnitSelect = insertSilenceDialog.querySelector<HTMLSelectElement>('[data-ins-sil-unit]')!;
  const insSilSummaryEl = insertSilenceDialog.querySelector<HTMLElement>('[data-ins-sil-summary]')!;
  const insSilCancelBtn = insertSilenceDialog.querySelector<HTMLButtonElement>('[data-ins-sil-cancel]')!;
  const insSilSubmitBtn = insertSilenceDialog.querySelector<HTMLButtonElement>('[data-ins-sil-submit]')!;
  const insSilWarningEl = insertSilenceDialog.querySelector<HTMLElement>('[data-ins-sil-warning]')!;

  // Export Audio (WAV / MP3 / OGG) Dialog
  const wavDialog = container.querySelector<HTMLDialogElement>('[data-wav-dialog]')!;
  const wavForm = wavDialog.querySelector<HTMLFormElement>('[data-wav-form]')!;
  const wavDescEl = wavDialog.querySelector<HTMLElement>('[data-wav-desc]')!;
  const wavFormatSelect = wavDialog.querySelector<HTMLSelectElement>('[data-wav-format]')!;
  const wavBitrateWrap = wavDialog.querySelector<HTMLElement>('[data-wav-bitrate-wrap]')!;
  const wavBitrateSelect = wavDialog.querySelector<HTMLSelectElement>('[data-wav-bitrate]')!;
  const wavOggQualityWrap = wavDialog.querySelector<HTMLElement>('[data-wav-ogg-quality-wrap]')!;
  const wavOggQualitySelect = wavDialog.querySelector<HTMLSelectElement>('[data-wav-ogg-quality]')!;
  const wavLoopSection = wavDialog.querySelector<HTMLElement>('[data-wav-loop-section]')!;
  const wavLoopsInput = wavDialog.querySelector<HTMLInputElement>('[data-wav-loops]')!;
  const wavFadeoutInput = wavDialog.querySelector<HTMLInputElement>('[data-wav-fadeout]')!;
  const wavFiniteSection = wavDialog.querySelector<HTMLElement>('[data-wav-finite-section]')!;
  const wavTailInput = wavDialog.querySelector<HTMLInputElement>('[data-wav-tail]')!;
  const wavUseMixCheck = wavDialog.querySelector<HTMLInputElement>('[data-wav-use-mix]')!;
  const wavSummaryEl = wavDialog.querySelector<HTMLElement>('[data-wav-summary]')!;
  const wavCancelBtn = wavDialog.querySelector<HTMLButtonElement>('[data-wav-cancel]')!;
  const wavSubmitBtn = wavDialog.querySelector<HTMLButtonElement>('[data-wav-submit]')!;
  const wavWarningEl = wavDialog.querySelector<HTMLElement>('[data-wav-warning]')!;

  // UI view state
  let activeTool: EditorTool = 'insert';
  let activeChannel: ChannelId = 'sq1';
  let selectedDuration = 8; // updated dynamically for active tempo
  let pxPerFrame = Number(zoomSlider.value);
  let scrollX = 0;
  // Center vertical scroll roughly around C4 (MIDI 60)
  let scrollY = Math.max(0, pitchToRowY(68));
  let playheadFrame = 0;
  let pastEndPlayhead: number | null = null;
  let playAnchorTimelineFrame = 0;
  let playAnchorScrollX = 0;
  let lastTransportStatus: TransportState['status'] = 'idle';
  let selectedNoteIds = new Set<string>();
  type EditorClipboard =
    | { readonly kind: 'notes'; readonly notes: readonly CopiedNote[] }
    | { readonly kind: 'envelopes'; readonly envelopes: CopiedEnvelopes };
  let clipboard: EditorClipboard | null = null;
  let hoveredEraseNoteId: string | null = null;
  let hoverInsert: HoverInsertPreview | null = null;
  let marquee: SelectionMarquee | null = null;
  let hoveredKeyPitch: number | null = null;
  let hoveredRollPitch: number | null = null;
  let eventHits: EventChipHit[] = [];
  let drag: DragInteraction = { kind: 'none' };
  let dragClientX = 0;
  let dragClientY = 0;
  let autoScrollRafId: number | null = null;
  let autoScrollLastTs = 0;
  let lastTempoForToolbar = -1;
  let lastBarForToolbar = -1;
  let lastSubdivisionsForToolbar = -1;
  let lastBeatUnitForToolbar = -1;
  let lengthDisplayMode: LengthDisplayMode = 'relative';
  let lastLengthModeForToolbar: LengthDisplayMode | null = null;
  let syncingHScroll = false;
  let draggingHScroll = false;
  let draggingRangeSlider: HTMLInputElement | null = null;
  let lastLoadedCompiled: CompiledSong | null = null;

  // Blur range sliders after mouse/pointer use so Space and other keyboard shortcuts work immediately
  for (const slider of Array.from(
    container.querySelectorAll<HTMLInputElement>('input[type="range"]'),
  )) {
    const markDragging = () => {
      draggingRangeSlider = slider;
    };
    const blurIfMouse = () => {
      if (draggingRangeSlider === slider) {
        draggingRangeSlider = null;
        slider.blur();
      }
    };
    slider.addEventListener('pointerdown', markDragging);
    slider.addEventListener('mousedown', markDragging);
    slider.addEventListener('pointerup', blurIfMouse);
    slider.addEventListener('mouseup', blurIfMouse);
    slider.addEventListener('change', blurIfMouse);
  }

  // Restore persisted Length display mode ('relative' by default, or 'frames')
  try {
    if (window.localStorage.getItem(LENGTH_MODE_STORAGE_KEY) === 'frames') {
      lengthDisplayMode = 'frames';
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }

  function syncLengthModeButton(): void {
    const isRel = lengthDisplayMode === 'relative';
    lengthModeToggleBtn.textContent = isRel ? '\u266a' : 'f';
    lengthModeToggleBtn.classList.toggle('is-active', isRel);
    lengthModeToggleBtn.title = isRel
      ? 'Showing bar-relative note values (click to switch to frames)'
      : 'Showing raw frames (click to switch to bar-relative note values)';
    lengthModeToggleBtn.setAttribute('aria-pressed', String(isRel));
  }
  syncLengthModeButton();

  // Import dialog tracking for default vs user-edited base addresses
  const importBaseUserEdited: Record<ChannelId, boolean> = {
    sq1: false,
    sq2: false,
    tri: false,
  };

  /** Maps monotonically increasing engine frames back to the visual timeline frame (wrapping through finite + infinite loops). */
  function toVisualFrame(rawEngineFrame: number, song: Song): number {
    return engineFrameToTimelineFrame(rawEngineFrame, song.finiteLoops, song.loop);
  }

  /** Returns the [startFrame, endFrame] span of the currently selected notes, or null if none selected. */
  function getSelectionBounds(): { readonly startFrame: number; readonly endFrame: number } | null {
    if (selectedNoteIds.size === 0) return null;
    const notes = getSong().tracks[activeChannel].notes.filter((n) => selectedNoteIds.has(n.id));
    if (notes.length === 0) return null;
    let minStart = Infinity;
    let maxEnd = 0;
    for (const n of notes) {
      if (n.startFrame < minStart) minStart = n.startFrame;
      const end = n.startFrame + n.durationFrames;
      if (end > maxEnd) maxEnd = end;
    }
    return maxEnd > minStart ? { startFrame: minStart, endFrame: maxEnd } : null;
  }

  function isAnyModalOpen(): boolean {
    return (
      playbackDialog.isOpen() ||
      envelopeDialog.isOpen() ||
      importDialog.open ||
      exportDialog.open ||
      romDialog.open ||
      helpDialog.open ||
      licensesDialog.open ||
      insertSilenceDialog.open ||
      wavDialog.open
    );
  }

  function clearHoverState(): void {
    if (
      hoverInsert !== null ||
      hoveredEraseNoteId !== null ||
      hoveredKeyPitch !== null ||
      hoveredRollPitch !== null
    ) {
      hoverInsert = null;
      hoveredEraseNoteId = null;
      hoveredKeyPitch = null;
      hoveredRollPitch = null;
      redrawAll();
    }
  }

  function getSong(): Song {
    return store.getSnapshot().song;
  }

  function getActiveTempo(): number {
    return getTempoAtFrame(getSong().tempoEvents, playheadFrame);
  }

  function getTimelineMaxFrames(): number {
    const song = getSong();
    let maxEnd = song.loop ? song.loop.endFrame : 0;
    for (const fl of song.finiteLoops) {
      if (fl.endFrame > maxEnd) maxEnd = fl.endFrame;
    }
    for (const ev of song.barEvents) {
      maxEnd = Math.max(maxEnd, ev.frame + ev.offsetFrames);
    }
    for (const ch of CHANNELS) {
      for (const n of song.tracks[ch].notes) {
        maxEnd = Math.max(maxEnd, n.startFrame + n.durationFrames);
      }
    }
    const lastBar = song.barEvents[song.barEvents.length - 1]?.barFrames ?? song.barFrames;
    return Math.max(512, maxEnd + lastBar * 4);
  }

  function clampScroll(): void {
    const viewW = rollWrap.clientWidth || 600;
    const viewH = rollWrap.clientHeight || 400;
    const maxScrollX = Math.max(0, getTimelineMaxFrames() * pxPerFrame - viewW);
    const maxScrollY = Math.max(0, ROLL_CONTENT_HEIGHT - viewH);
    scrollX = Math.max(0, Math.min(maxScrollX, scrollX));
    scrollY = Math.max(0, Math.min(maxScrollY, scrollY));

    hscrollContent.style.width = `${Math.ceil(getTimelineMaxFrames() * pxPerFrame)}px`;
    if (!draggingHScroll && Math.abs(hscrollContainer.scrollLeft - scrollX) > 1) {
      syncingHScroll = true;
      hscrollContainer.scrollLeft = scrollX;
      syncingHScroll = false;
    }
  }

  function buildResizeDurationMap(
    song: Song,
    resizeDrag: Extract<DragInteraction, { readonly kind: 'resize-note' }>,
  ): Map<string, number> {
    const map = new Map<string, number>();
    const delta = resizeDrag.previewDuration - resizeDrag.originalDuration;
    if (delta === 0) return map;

    for (const n of song.tracks[activeChannel].notes) {
      if (!resizeDrag.targetIds.has(n.id)) continue;
      if (n.id === resizeDrag.noteId) {
        map.set(n.id, resizeDrag.previewDuration);
      } else {
        const tempo = getTempoAtFrame(song.tempoEvents, n.startFrame);
        const snapped = snapToValidDuration(Math.max(1, n.durationFrames + delta), tempo);
        map.set(n.id, snapped);
      }
    }
    return map;
  }

  function computeDragPreviewNotes(song: Song): readonly SongNote[] | null {
    const baseNotes = song.tracks[activeChannel].notes;
    if (drag.kind === 'move-notes') {
      if (drag.deltaFrames === 0 && drag.deltaPitch === 0) return null;
      return computeMovedChannelNotes(
        baseNotes,
        activeChannel,
        selectedNoteIds,
        drag.deltaFrames,
        drag.deltaPitch,
      );
    }
    if (drag.kind === 'resize-note') {
      return computeResizedNotesMap(baseNotes, buildResizeDurationMap(song, drag));
    }
    if (drag.kind === 'insert-drag') {
      const previewNote: SongNote = {
        id: drag.noteId,
        startFrame: drag.startFrame,
        durationFrames: drag.previewDuration,
        pitch: drag.pitch,
      };
      return mergeMonophonicNotes(baseNotes, [previewNote]);
    }
    return null;
  }

  function buildViewport(song: Song): RenderViewport {
    return {
      scrollX,
      scrollY,
      pxPerFrame,
      playheadFrame,
      returnAnchorFrame:
        returnOnPauseCheck.checked && transport.getState().status === 'playing'
          ? playAnchorTimelineFrame
          : null,
      activeChannel,
      selectedNoteIds,
      hoveredEraseNoteId,
      hoverInsert,
      marquee,
      hoveredKeyPitch:
        drag.kind === 'insert-drag'
          ? drag.pitch
          : drag.kind === 'move-notes'
            ? drag.anchorPitch + drag.deltaPitch
            : (hoveredKeyPitch ?? hoveredRollPitch),
      activeChannelNotesOverride: computeDragPreviewNotes(song),
    };
  }

  function redrawAll(): void {
    clampScroll();
    const song = getSong();
    const vp = buildViewport(song);
    eventHits = renderEventsCanvas(eventsCanvas, song, vp);
    renderKeyboardCanvas(keyboardCanvas, vp);
    renderPianoRollCanvas(rollCanvas, song, vp);
  }

  function rebuildLengthButtons(force = false): void {
    const song = getSong();
    const tempo = getActiveTempo();
    const activeBar = getBarSectionAtFrame(song.barEvents, playheadFrame);
    if (
      !force &&
      tempo === lastTempoForToolbar &&
      activeBar.barFrames === lastBarForToolbar &&
      activeBar.subdivisions === lastSubdivisionsForToolbar &&
      activeBar.beatUnit === lastBeatUnitForToolbar &&
      lengthDisplayMode === lastLengthModeForToolbar
    ) {
      // Just update active button highlight
      lengthBtnsContainer.querySelectorAll<HTMLButtonElement>('[data-len-frames]').forEach((b) => {
        b.classList.toggle('is-active', Number(b.dataset.lenFrames) === selectedDuration);
      });
      return;
    }

    lastTempoForToolbar = tempo;
    lastBarForToolbar = activeBar.barFrames;
    lastSubdivisionsForToolbar = activeBar.subdivisions;
    lastBeatUnitForToolbar = activeBar.beatUnit;
    lastLengthModeForToolbar = lengthDisplayMode;
    const options = getTempoDurations(tempo);

    // Ensure selectedDuration exists in the current tempo table
    if (!options.some((o) => o.frames === selectedDuration)) {
      selectedDuration = snapToValidDuration(selectedDuration, tempo);
    }

    lengthBtnsContainer.replaceChildren();
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn btn-len${opt.frames === selectedDuration ? ' is-active' : ''}`;
      btn.dataset.lenFrames = String(opt.frames);

      const rel = classifyBarRelativeDuration(
        opt.frames,
        activeBar.barFrames,
        activeBar.subdivisions,
        activeBar.beatUnit,
      );
      btn.dataset.noteKind = rel.kind;

      const hexCode = opt.lengthIndex.toString(16).toUpperCase();
      btn.title =
        rel.kind !== 'frames'
          ? `${rel.description} \u2014 ${opt.frames} frames (FF1 code $${hexCode})`
          : `${opt.frames} frames (FF1 code $${hexCode})`;
      btn.setAttribute('aria-label', btn.title);

      if (lengthDisplayMode === 'relative' && mountNoteValueIcon(btn, rel.kind)) {
        btn.classList.add('btn-len-icon');
      } else {
        btn.textContent = `${opt.frames}f`;
      }

      btn.addEventListener('click', () => {
        selectedDuration = opt.frames;
        rebuildLengthButtons();
      });

      lengthBtnsContainer.appendChild(btn);
    }
  }

  function syncChannelSidebar(): void {
    const song = getSong();
    for (const ch of CHANNELS) {
      const box = container.querySelector<HTMLElement>(`[data-channel-box="${ch}"]`);
      box?.classList.toggle('is-editing', ch === activeChannel);

      const mode = song.channelModes[ch];
      for (const m of ['enabled', 'dimmed', 'disabled'] as const) {
        const btn = container.querySelector<HTMLButtonElement>(`[data-ch-mode="${ch}:${m}"]`);
        btn?.classList.toggle('is-active', mode === m);
      }
    }
  }

  function syncTransportFromStore(): void {
    const snap = store.getSnapshot();
    const song = snap.song;

    // Apply 3-state channel gains live (enabled=1.0, dimmed=0.25, disabled=0.0) without interrupting playback.
    for (const ch of CHANNELS) {
      transport.setChannelGain(ch, CHANNEL_MODE_GAIN[song.channelModes[ch]]);
    }

    // Only reload the engine into transport when compiled bytecode actually changed.
    if (snap.compiled && snap.compiled !== lastLoadedCompiled) {
      lastLoadedCompiled = snap.compiled;
      const tState = transport.getState();
      const wasPlaying = tState.status === 'playing';
      const visualFrame = pastEndPlayhead ?? toVisualFrame(tState.frame, song);

      transport.load(
        snap.compiled.loaded.memory,
        snap.compiled.loaded.pointers,
        snap.compiled.loaded.active,
      );

      if (visualFrame > 0 && visualFrame < snap.compiled.totalFrames) {
        pastEndPlayhead = null;
        transport.seekToFrame(timelineFrameToEngineFrame(visualFrame, song.finiteLoops));
      } else if (pastEndPlayhead !== null) {
        pastEndPlayhead = Math.min(pastEndPlayhead, getMaxPlayheadFrame(song));
        playheadFrame = pastEndPlayhead;
      }
      if (wasPlaying) {
        void transport.play();
      }
    }
  }

  function syncBarSectionInputs(): void {
    const sec = getBarSectionAtFrame(getSong().barEvents, playheadFrame);
    if (document.activeElement !== barFramesInput) {
      barFramesInput.value = String(sec.barFrames);
    }
    if (document.activeElement !== barOffsetInput) {
      barOffsetInput.value = String(sec.offsetFrames);
    }
    if (document.activeElement !== barSubdivisionsInput) {
      barSubdivisionsInput.value = String(sec.subdivisions);
    }
    if (document.activeElement !== barBeatUnitSelect) {
      barBeatUnitSelect.value = String(sec.beatUnit);
    }
  }

  function syncSelectionButtons(): void {
    const song = getSong();
    const hasSelection = selectedNoteIds.size > 0;
    barFromSelBtn.disabled = !hasSelection;
    copyBtn.disabled = !hasSelection;

    const hasSelectedEnvelopes =
      hasSelection &&
      activeChannel !== 'tri' &&
      extractSelectedEnvelopes(song.tracks[activeChannel], selectedNoteIds) !== null;
    copyEnvelopesBtn.disabled = !hasSelectedEnvelopes;

    const channelEnabled = song.channelModes[activeChannel] === 'enabled';
    if (!clipboard) {
      pasteBtn.disabled = true;
      pasteBtn.title = 'Paste at playhead (Ctrl+V)';
    } else if (clipboard.kind === 'notes') {
      pasteBtn.disabled = !channelEnabled;
      pasteBtn.title = 'Paste notes at playhead (Ctrl+V)';
    } else {
      pasteBtn.disabled = activeChannel === 'tri' || !channelEnabled;
      pasteBtn.title =
        activeChannel === 'tri'
          ? 'Switch to Square 1 or Square 2 to paste envelopes'
          : 'Paste envelopes at playhead (Ctrl+V)';
    }
  }

  function copySelectedNotes(): void {
    if (selectedNoteIds.size === 0) return;
    const notes = getSong().tracks[activeChannel].notes.filter((n) => selectedNoteIds.has(n.id));
    if (notes.length === 0) return;

    let minStart = Infinity;
    for (const n of notes) {
      if (n.startFrame < minStart) minStart = n.startFrame;
    }
    const copiedNotes: CopiedNote[] = notes.map((n) => ({
      offsetFrame: n.startFrame - minStart,
      durationFrames: n.durationFrames,
      pitch: n.pitch,
    }));
    clipboard = { kind: 'notes', notes: copiedNotes };
    syncSelectionButtons();
    statusEl.classList.remove('is-error');
    statusEl.textContent = `Copied ${copiedNotes.length} note${copiedNotes.length === 1 ? '' : 's'} from ${CHANNEL_DISPLAY_NAME[activeChannel]}`;
  }

  function copySelectedEnvelopes(): void {
    if (selectedNoteIds.size === 0) return;
    if (activeChannel === 'tri') {
      statusEl.classList.remove('is-error');
      statusEl.textContent = 'Triangle channel does not have envelope events.';
      return;
    }
    const extracted = extractSelectedEnvelopes(getSong().tracks[activeChannel], selectedNoteIds);
    if (!extracted) {
      statusEl.classList.remove('is-error');
      statusEl.textContent = 'No envelope changes found in selected notes.';
      return;
    }
    clipboard = { kind: 'envelopes', envelopes: extracted };
    syncSelectionButtons();
    statusEl.classList.remove('is-error');
    const count = extracted.events.length;
    statusEl.textContent = `Copied ${count} envelope change${count === 1 ? '' : 's'} from ${CHANNEL_DISPLAY_NAME[activeChannel]}`;
  }

  function pasteAtPlayhead(): void {
    if (!clipboard) return;
    if (getSong().channelModes[activeChannel] !== 'enabled') return;

    if (clipboard.kind === 'notes') {
      const pastedIds = store.pasteNotes(activeChannel, playheadFrame, clipboard.notes);
      if (pastedIds.length === 0) return;
      selectedNoteIds = new Set(pastedIds);
      syncSelectionButtons();
      redrawAll();
      return;
    }

    if (activeChannel === 'tri') {
      statusEl.classList.remove('is-error');
      statusEl.textContent = 'Switch to Square 1 or Square 2 to paste envelopes.';
      return;
    }
    const count = store.pasteEnvelopes(activeChannel, playheadFrame, clipboard.envelopes);
    if (count === 0) return;
    if (!store.getSnapshot().compileError) {
      statusEl.classList.remove('is-error');
      statusEl.textContent = `Pasted ${count} envelope change${count === 1 ? '' : 's'} to ${CHANNEL_DISPLAY_NAME[activeChannel]} at ${playheadFrame}f`;
    }
    redrawAll();
  }

  function syncUiFromStore(): void {
    const snap = store.getSnapshot();
    const song = snap.song;

    if (document.activeElement !== titleInput) {
      titleInput.value = song.title;
    }
    syncBarSectionInputs();

    undoBtn.disabled = !snap.canUndo;
    redoBtn.disabled = !snap.canRedo;

    // Drop any selected IDs that no longer exist on activeChannel
    const validIds = new Set(song.tracks[activeChannel].notes.map((n) => n.id));
    for (const id of Array.from(selectedNoteIds)) {
      if (!validIds.has(id)) selectedNoteIds.delete(id);
    }
    syncSelectionButtons();

    if (snap.compileError) {
      statusEl.textContent = `Compile error: ${snap.compileError}`;
      statusEl.classList.add('is-error');
    } else if (snap.compiled) {
      const wCount = snap.compiled.warnings.length;
      const endMode = song.loop
        ? `Loop $${song.loop.startFrame}f–${song.loop.endFrame}f ($D0)`
        : `End ${snap.compiled.totalFrames}f (implicit $FF)`;
      const totalBytes =
        snap.compiled.tracks.sq1.length +
        snap.compiled.tracks.sq2.length +
        snap.compiled.tracks.tri.length;
      statusEl.textContent =
        `${endMode} | ${totalBytes} B total` +
        (wCount > 0 ? ` | ${wCount} warning(s)` : ' | Auto-saved');
      statusEl.classList.remove('is-error');
    }

    syncChannelSidebar();
    rebuildLengthButtons();
    redrawAll();
  }

  function setActiveTool(tool: EditorTool): void {
    activeTool = tool;
    if (tool !== 'insert') hoverInsert = null;
    if (tool !== 'erase') hoveredEraseNoteId = null;
    if (tool !== 'select') hoveredRollPitch = null;
    rollCanvas.style.cursor = '';
    for (const btn of toolBtns) {
      btn.classList.toggle('is-active', btn.dataset.tool === tool);
    }
    rollCanvas.dataset.tool = tool;
    redrawAll();
  }

  function setActiveChannel(ch: ChannelId): void {
    if (activeChannel === ch) return;
    activeChannel = ch;
    selectedNoteIds.clear();
    hoveredEraseNoteId = null;
    hoverInsert = null;
    // Automatically enable a channel if the user explicitly clicks it to edit while disabled
    if (getSong().channelModes[ch] === 'disabled') {
      store.setChannelMode(ch, 'enabled');
    }
    syncSelectionButtons();
    syncChannelSidebar();
    redrawAll();
  }

  function snapFrameForInsert(rawFrame: number, altFine: boolean): number {
    const song = getSong();
    const tempo = getTempoAtFrame(song.tempoEvents, Math.max(0, Math.floor(rawFrame)));
    const smallest = getSortedTempoDurations(tempo)[0]?.frames ?? 1;
    const step = altFine ? smallest : selectedDuration;
    const snapped = snapFrameToBarGrid(song.barEvents, rawFrame, step);

    // Magnetic snap to the end of the nearest note on the active channel (within 6 px)
    const notes = song.tracks[activeChannel].notes;
    let bestSnap = snapped;
    let bestPxDist = 6;
    for (const n of notes) {
      const end = n.startFrame + n.durationFrames;
      const distPx = Math.abs(rawFrame - end) * pxPerFrame;
      if (distPx < bestPxDist) {
        bestPxDist = distPx;
        bestSnap = end;
      }
    }
    return bestSnap;
  }

  function hitTestActiveNote(canvasX: number, canvasY: number): { note: SongNote; onRightEdge: boolean } | null {
    const song = getSong();
    // Dimmed and disabled channels are locked from editing (ghost layers).
    if (song.channelModes[activeChannel] !== 'enabled') return null;

    const notes = song.tracks[activeChannel].notes;

    // Pass 1: exact note body [x0, x1) so adjacent same-pitch notes never steal
    // the previous note's right-edge resize handle via their left diamond halo.
    for (let i = notes.length - 1; i >= 0; i--) {
      const n = notes[i];
      const rowY = pitchToRowY(n.pitch) - scrollY;
      if (canvasY < rowY - 2 || canvasY > rowY + KEY_ROW_HEIGHT + 2) continue;

      const x0 = frameToX(n.startFrame, scrollX, pxPerFrame);
      const x1 = frameToX(n.startFrame + n.durationFrames, scrollX, pxPerFrame);
      const rawW = x1 - x0;

      if (canvasX >= x0 && canvasX < x1) {
        const edgeZone = Math.min(7, Math.max(3, Math.floor(rawW * 0.35)));
        const onRightEdge = rawW >= 8 && canvasX >= x1 - edgeZone;
        return { note: n, onRightEdge };
      }
    }

    // Pass 2: forgiving halo around isolated note diamonds (left) and tails (right)
    for (let i = notes.length - 1; i >= 0; i--) {
      const n = notes[i];
      const rowY = pitchToRowY(n.pitch) - scrollY;
      if (canvasY < rowY - 2 || canvasY > rowY + KEY_ROW_HEIGHT + 2) continue;

      const x0 = frameToX(n.startFrame, scrollX, pxPerFrame);
      const rawW = n.durationFrames * pxPerFrame;
      const x1 = x0 + Math.max(8, rawW);

      if (canvasX >= x0 - 6 && canvasX <= x1 + 4) {
        const edgeZone = Math.min(7, Math.max(3, Math.floor(rawW * 0.35)));
        const onRightEdge = rawW >= 8 && canvasX >= x1 - edgeZone;
        return { note: n, onRightEdge };
      }
    }
    return null;
  }

  const CHANNEL_DISPLAY_NAME: Record<ChannelId, string> = {
    sq1: 'Square 1',
    sq2: 'Square 2',
    tri: 'Triangle',
  };

  function refreshExportDialog(): void {
    const song = getSong();
    const bases = {
      sq1: DEFAULT_CHANNEL_BASE.sq1,
      sq2: DEFAULT_CHANNEL_BASE.sq2,
      tri: DEFAULT_CHANNEL_BASE.tri,
    };

    const baseInputs: Record<ChannelId, HTMLInputElement> = {
      sq1: exportDialog.querySelector<HTMLInputElement>('[data-exp-base="sq1"]')!,
      sq2: exportDialog.querySelector<HTMLInputElement>('[data-exp-base="sq2"]')!,
      tri: exportDialog.querySelector<HTMLInputElement>('[data-exp-base="tri"]')!,
    };
    for (const ch of CHANNELS) {
      baseInputs[ch].classList.remove('is-invalid');
    }

    let parseFailedChannel: ChannelId | null = null;
    try {
      for (const ch of CHANNELS) {
        parseFailedChannel = ch;
        bases[ch] = parseHexAddress(baseInputs[ch].value);
      }
      parseFailedChannel = null;

      const optimize = expOptimizeCheck.checked;
      const compiled = compileSong(song, { targetBases: bases, optimize });
      const opt = compiled.optimization;
      for (const ch of CHANNELS) {
        const ta = exportDialog.querySelector<HTMLTextAreaElement>(`[data-exp-hex="${ch}"]`)!;
        const lenEl = exportDialog.querySelector<HTMLElement>(`[data-exp-len="${ch}"]`)!;
        ta.value = compiled.hex[ch];

        const bytesLen = compiled.tracks[ch].length;
        if (opt) {
          const saved = Math.max(0, opt.unoptimizedBytes[ch] - bytesLen);
          const details: string[] = [];
          if (saved > 0) details.push(`-${saved} B`);
          if (opt.autoLoopsInserted[ch] > 0) {
            const count = opt.autoLoopsInserted[ch];
            details.push(`${count} loop${count === 1 ? '' : 's'}`);
          }
          if (opt.infiniteLoopFolded[ch]) details.push('folded $D0');
          if (opt.introSuffixFolded[ch]) details.push('folded intro');
          if (opt.trailingSilenceLooped[ch]) details.push('4B rest loop');
          lenEl.textContent =
            details.length > 0 ? `(${bytesLen} B, ${details.join(', ')})` : `(${bytesLen} B)`;
        } else {
          lenEl.textContent = `(${bytesLen} B)`;
        }
      }

      // Check for overlapping address ranges or $FFFF overflow across non-empty tracks
      const overlaps = findTrackAddressOverlaps(
        CHANNELS.map((ch) => ({
          id: ch,
          base: bases[ch],
          length: compiled.tracks[ch].length,
        })),
      );
      const addrWarnings: string[] = [];
      for (const ov of overlaps) {
        const c1 = ov.first.id as ChannelId;
        const c2 = ov.second.id as ChannelId;
        baseInputs[c1].classList.add('is-invalid');
        baseInputs[c2].classList.add('is-invalid');
        addrWarnings.push(
          `${CHANNEL_DISPLAY_NAME[c1]} ($${formatHexAddress(ov.first.start)}–$${formatHexAddress(ov.first.endInclusive)}) overlaps ${CHANNEL_DISPLAY_NAME[c2]} ($${formatHexAddress(ov.second.start)}–$${formatHexAddress(ov.second.endInclusive)})`,
        );
      }
      for (const ch of CHANNELS) {
        const len = compiled.tracks[ch].length;
        if (len > 0 && bases[ch] + len > 0x10000) {
          baseInputs[ch].classList.add('is-invalid');
          addrWarnings.push(
            `${CHANNEL_DISPLAY_NAME[ch]} overflows $FFFF ($${formatHexAddress(bases[ch])} + ${len} B)`,
          );
        }
      }

      const endNote = song.loop
        ? `Song loops via $D0 (${song.loop.startFrame}f–${song.loop.endFrame}f).`
        : `No loop set — implicit $FF stop appended at frame ${compiled.totalFrames}.`;
      let optNote = '';
      if (opt) {
        const unoptTotal =
          opt.unoptimizedBytes.sq1 + opt.unoptimizedBytes.sq2 + opt.unoptimizedBytes.tri;
        const optTotal = opt.optimizedBytes.sq1 + opt.optimizedBytes.sq2 + opt.optimizedBytes.tri;
        const pct = unoptTotal > 0 ? Math.round((opt.totalSavedBytes / unoptTotal) * 100) : 0;
        optNote =
          opt.totalSavedBytes > 0
            ? ` Optimized: ${unoptTotal} B → ${optTotal} B (saved ${opt.totalSavedBytes} B / ${pct}%).`
            : ` Optimized: ${optTotal} B (already minimal).`;
      }

      expStatusEl.classList.remove('is-error');
      expStatusEl.textContent = `${endNote}${optNote}`;

      const warningLines: string[] = [];
      for (const w of addrWarnings) {
        warningLines.push(`Overlap warning: ${w}.`);
      }
      for (const w of compiled.warnings) {
        warningLines.push(`Warning (${CHANNEL_DISPLAY_NAME[w.channel]} @ ${w.frame}f): ${w.message}`);
      }
      if (warningLines.length > 0) {
        expWarningEl.hidden = false;
        expWarningEl.textContent = warningLines.join('\n');
      } else {
        expWarningEl.hidden = true;
      }
    } catch (err) {
      if (parseFailedChannel) {
        baseInputs[parseFailedChannel].classList.add('is-invalid');
      }
      expWarningEl.hidden = false;
      expWarningEl.textContent = `Export error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // ---- Wire Top Bar & Tool Events ----
  titleInput.addEventListener('input', () => {
    store.setTitle(titleInput.value);
  });

  newBtn.addEventListener('click', () => {
    const confirmed = window.confirm(
      'Start a new empty song? This will replace the current song (you can still Undo with Ctrl+Z).',
    );
    if (!confirmed) return;
    transport.stop();
    pastEndPlayhead = null;
    playAnchorTimelineFrame = 0;
    playAnchorScrollX = 0;
    selectedNoteIds.clear();
    store.replaceSong(createEmptySong());
  });

  saveJsonBtn.addEventListener('click', () => {
    const song = getSong();
    const safeName = (song.title || 'ff1-song').replace(/[^a-z0-9_-]+/gi, '_').toLowerCase();
    const fileName = `${safeName}.ff1song.json`;
    const bytes = new TextEncoder().encode(serializeSong(song));
    void saveExportFile({
      fileName,
      mimeType: 'application/json',
      bytes,
      filterName: 'MagicalLute Song',
      extensions: ['json'],
    })
      .then((res) => {
        if (!res.saved) return;
        statusEl.classList.remove('is-error');
        statusEl.textContent = `Saved ${res.savedPath ?? fileName}`;
      })
      .catch((err: unknown) => {
        statusEl.classList.add('is-error');
        statusEl.textContent = `Save error: ${err instanceof Error ? err.message : String(err)}`;
      });
  });

  loadJsonBtn.addEventListener('click', () => {
    jsonFileInput.value = '';
    jsonFileInput.click();
  });

  jsonFileInput.addEventListener('change', () => {
    const file = jsonFileInput.files?.[0];
    if (!file) return;
    void file.text().then((text) => {
      try {
        const song = deserializeSong(text);
        transport.stop();
        pastEndPlayhead = null;
        playAnchorTimelineFrame = 0;
        playAnchorScrollX = 0;
        selectedNoteIds.clear();
        store.replaceSong(song);
      } catch (err) {
        statusEl.textContent = `JSON load error: ${err instanceof Error ? err.message : String(err)}`;
        statusEl.classList.add('is-error');
      }
    });
  });

  function validateImportLoopBounds(): void {
    const warnings: string[] = [];

    for (const ch of CHANNELS) {
      const baseInp = importDialog.querySelector<HTMLInputElement>(`[data-imp-base="${ch}"]`)!;
      const hexTa = importDialog.querySelector<HTMLTextAreaElement>(`[data-imp-hex="${ch}"]`)!;
      const rawHex = hexTa.value.trim();

      if (rawHex.length === 0) {
        baseInp.classList.remove('is-invalid');
        continue;
      }

      let bytes: Uint8Array;
      try {
        bytes = parseHexBytes(rawHex);
      } catch {
        // Ignore partial/invalid hex while user is still typing
        baseInp.classList.remove('is-invalid');
        continue;
      }

      if (bytes.length === 0) {
        baseInp.classList.remove('is-invalid');
        continue;
      }

      let baseAddr: number;
      try {
        baseAddr = parseHexAddress(baseInp.value);
      } catch {
        baseInp.classList.add('is-invalid');
        warnings.push(`${CHANNEL_DISPLAY_NAME[ch]}: invalid base address.`);
        continue;
      }

      const oob = findOutOfBoundsLoopPointers(bytes, baseAddr);
      if (oob.length > 0) {
        baseInp.classList.add('is-invalid');
        const first = oob[0];
        const endAddr = Math.min(0xffff, baseAddr + bytes.length - 1);
        const extra = oob.length > 1 ? ` (+${oob.length - 1} more)` : '';
        warnings.push(
          `${CHANNEL_DISPLAY_NAME[ch]}: $${formatHexByte(first.opcode)} loop targets $${formatHexAddress(first.targetAddress)}, outside track range $${formatHexAddress(baseAddr)}–$${formatHexAddress(endAddr)}${extra}.`,
        );
      } else {
        baseInp.classList.remove('is-invalid');
      }
    }

    if (warnings.length > 0) {
      impStatusEl.hidden = false;
      impStatusEl.textContent = warnings.map((w) => `Warning: ${w}`).join('\n');
    } else {
      impStatusEl.hidden = true;
    }
  }

  openImportHexBtn.addEventListener('click', () => {
    validateImportLoopBounds();
    importDialog.showModal();
  });

  for (const ch of CHANNELS) {
    const baseInp = importDialog.querySelector<HTMLInputElement>(`[data-imp-base="${ch}"]`)!;
    const hexTa = importDialog.querySelector<HTMLTextAreaElement>(`[data-imp-hex="${ch}"]`)!;

    baseInp.addEventListener('input', () => {
      const defaultHex = formatHexAddress(DEFAULT_CHANNEL_BASE[ch]);
      importBaseUserEdited[ch] = baseInp.value.trim().toUpperCase() !== defaultHex;
      validateImportLoopBounds();
    });

    hexTa.addEventListener('input', () => {
      if (!importBaseUserEdited[ch]) {
        try {
          const bytes = parseHexBytes(hexTa.value);
          const detected = detectTrailingLoopBaseAddress(bytes);
          if (detected !== null) {
            baseInp.value = formatHexAddress(detected);
          }
        } catch {
          // Ignore partial/invalid hex while user is still editing.
        }
      }
      validateImportLoopBounds();
    });
  }

  impCancelBtn.addEventListener('click', () => importDialog.close());

  importForm.addEventListener('submit', (e) => {
    e.preventDefault();
    try {
      const sq1Hex = importDialog.querySelector<HTMLTextAreaElement>('[data-imp-hex="sq1"]')!.value;
      const sq2Hex = importDialog.querySelector<HTMLTextAreaElement>('[data-imp-hex="sq2"]')!.value;
      const triHex = importDialog.querySelector<HTMLTextAreaElement>('[data-imp-hex="tri"]')!.value;
      const sq1BaseHex = importDialog.querySelector<HTMLInputElement>('[data-imp-base="sq1"]')!.value;
      const sq2BaseHex = importDialog.querySelector<HTMLInputElement>('[data-imp-base="sq2"]')!.value;
      const triBaseHex = importDialog.querySelector<HTMLInputElement>('[data-imp-base="tri"]')!.value;

      const loaded = loadHexTracks({
        sq1Hex,
        sq2Hex,
        triHex,
        sq1BaseHex,
        sq2BaseHex,
        triBaseHex,
      });
      const imported = decompileTracks(loaded.memory, loaded.pointers, loaded.active, {
        title: 'Imported Song',
      });
      transport.stop();
      pastEndPlayhead = null;
      playAnchorTimelineFrame = 0;
      playAnchorScrollX = 0;
      selectedNoteIds.clear();
      store.replaceSong(imported);
      importDialog.close();
    } catch (err) {
      impStatusEl.hidden = false;
      impStatusEl.classList.add('is-error');
      impStatusEl.textContent = `Import error: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  openExportHexBtn.addEventListener('click', () => {
    refreshExportDialog();
    exportDialog.showModal();
  });

  expCloseBtn.addEventListener('click', () => exportDialog.close());
  expOptimizeCheck.addEventListener('change', refreshExportDialog);

  exportDialog.querySelectorAll<HTMLInputElement>('[data-exp-base]').forEach((inp) => {
    inp.addEventListener('input', refreshExportDialog);
  });

  exportDialog.querySelectorAll<HTMLButtonElement>('[data-exp-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ch = btn.dataset.expCopy as ChannelId;
      const ta = exportDialog.querySelector<HTMLTextAreaElement>(`[data-exp-hex="${ch}"]`)!;
      void navigator.clipboard?.writeText(ta.value);
      const orig = btn.textContent;
      btn.textContent = 'Copied!';
      window.setTimeout(() => {
        btn.textContent = orig;
      }, 900);
    });
  });

  function setUtilitiesMenuOpen(open: boolean): void {
    utilitiesMenu.hidden = !open;
    utilitiesDropdown.classList.toggle('is-open', open);
    utilitiesBtn.setAttribute('aria-expanded', String(open));
  }

  utilitiesBtn.addEventListener('click', () => {
    setUtilitiesMenuOpen(Boolean(utilitiesMenu.hidden));
  });

  openHelpBtn.addEventListener('click', () => {
    setUtilitiesMenuOpen(false);
    clearHoverState();
    helpDialog.showModal();
  });

  helpCloseBtn.addEventListener('click', () => helpDialog.close());

  openLicensesBtn.addEventListener('click', () => {
    licensesDialog.showModal();
  });

  licensesCloseBtn.addEventListener('click', () => licensesDialog.close());

  function refreshRomDialog(): void {
    if (cachedBaseRom) {
      const hdrLabel = cachedBaseRom.headerSize === 16 ? 'iNES header' : 'headerless';
      romSavedInfoEl.textContent = `Saved ROM: ${cachedBaseRom.fileName} (${cachedBaseRom.bytes.length.toLocaleString()} B, ${hdrLabel})`;
      romPickBtn.textContent = 'Change ROM (.nes)';
      romClearBtn.hidden = false;
    } else {
      romSavedInfoEl.textContent =
        'No base FF1 ROM saved yet. Select a .nes file once — it will be saved in local storage for future use.';
      romPickBtn.textContent = 'Select FF1 ROM (.nes)';
      romClearBtn.hidden = true;
    }

    if (!cachedBaseRom) {
      romStatusEl.hidden = true;
      romDownloadBtn.disabled = true;
      return;
    }

    try {
      const preview = patchFf1RomWithSong(cachedBaseRom.bytes, getSong(), { optimize: true });
      romStatusEl.hidden = false;
      romStatusEl.classList.remove('is-error');
      romStatusEl.textContent =
        `Sq1 ${formatHexAddress(preview.pointers.sq1)} (${preview.channelSizes.sq1} B) | ` +
        `Sq2 ${formatHexAddress(preview.pointers.sq2)} (${preview.channelSizes.sq2} B) | ` +
        `Tri ${formatHexAddress(preview.pointers.tri)} (${preview.channelSizes.tri} B) — ` +
        `${preview.totalScoreBytes.toLocaleString()} / ${preview.maxScoreBytes.toLocaleString()} B across all ${preview.songSlotsPatched} song slots.`;
      romDownloadBtn.disabled = false;
    } catch (err) {
      romStatusEl.hidden = false;
      romStatusEl.classList.add('is-error');
      romStatusEl.textContent = err instanceof Error ? err.message : String(err);
      romDownloadBtn.disabled = true;
    }
  }

  function refreshInsertSilenceDialog(): number {
    insSilAmountInput.classList.remove('is-invalid');
    insSilWarningEl.hidden = true;
    insSilSubmitBtn.disabled = false;

    const song = getSong();
    const activeBar = getBarSectionAtFrame(song.barEvents, playheadFrame);
    const barFrames = activeBar.barFrames;
    const raw = insSilAmountInput.value.trim();

    if (!/^\d+$/.test(raw)) {
      insSilAmountInput.classList.add('is-invalid');
      insSilSummaryEl.textContent = '';
      insSilWarningEl.textContent = 'Duration must be a positive integer.';
      insSilWarningEl.hidden = false;
      insSilSubmitBtn.disabled = true;
      return 0;
    }

    const amount = Number.parseInt(raw, 10);
    if (amount <= 0) {
      insSilAmountInput.classList.add('is-invalid');
      insSilSummaryEl.textContent = '';
      insSilWarningEl.textContent = 'Duration must be at least 1.';
      insSilWarningEl.hidden = false;
      insSilSubmitBtn.disabled = true;
      return 0;
    }

    const isBars = insSilUnitSelect.value === 'bars';
    const deltaFrames = isBars ? amount * barFrames : amount;
    insSilSummaryEl.textContent = isBars
      ? `= ${deltaFrames} frames (${amount} bar${amount === 1 ? '' : 's'} × ${barFrames}f)`
      : `= ${deltaFrames} frame${deltaFrames === 1 ? '' : 's'}`;

    try {
      compileSong(insertSilenceInSong(song, playheadFrame, deltaFrames));
    } catch (err) {
      if (err instanceof SongCompileError) {
        insSilAmountInput.classList.add('is-invalid');
        insSilWarningEl.textContent = `Warning: ${err.message}`;
        insSilWarningEl.hidden = false;
      }
    }

    return deltaFrames;
  }

  insSilAmountInput.addEventListener('input', refreshInsertSilenceDialog);
  insSilAmountInput.addEventListener('change', refreshInsertSilenceDialog);
  insSilUnitSelect.addEventListener('change', () => {
    const barFrames = getBarSectionAtFrame(getSong().barEvents, playheadFrame).barFrames;
    const cur = Number.parseInt(insSilAmountInput.value.trim(), 10);
    if (Number.isFinite(cur) && cur > 0) {
      insSilAmountInput.value =
        insSilUnitSelect.value === 'frames'
          ? String(cur * barFrames)
          : String(Math.max(1, Math.round(cur / barFrames)));
    }
    refreshInsertSilenceDialog();
  });
  insSilCancelBtn.addEventListener('click', () => insertSilenceDialog.close());
  insSilForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const deltaFrames = refreshInsertSilenceDialog();
    if (deltaFrames <= 0) return;
    const at = playheadFrame;
    store.insertSilence(at, deltaFrames);
    insertSilenceDialog.close();
    statusEl.classList.remove('is-error');
    statusEl.textContent = `Inserted ${deltaFrames}f of silence before frame ${at} (Ctrl+Z to undo)`;
  });

  for (const btn of utilityActionBtns) {
    btn.addEventListener('click', () => {
      const action = btn.dataset.utilityAction;
      setUtilitiesMenuOpen(false);
      if (action === 'swap-sq1-sq2') {
        store.swapSquareChannels();
      } else if (action === 'remove-redundant-data') {
        const stats = store.removeRedundantData();
        statusEl.classList.remove('is-error');
        if (stats.totalChanges === 0) {
          statusEl.textContent = 'No redundant tempo, envelope, or triangle note data found.';
        } else {
          const parts: string[] = [];
          if (stats.removedTempoEvents > 0) {
            parts.push(`${stats.removedTempoEvents} tempo event${stats.removedTempoEvents === 1 ? '' : 's'}`);
          }
          if (stats.removedEnvelopeEvents > 0) {
            parts.push(
              `${stats.removedEnvelopeEvents} envelope event${stats.removedEnvelopeEvents === 1 ? '' : 's'}`,
            );
          }
          if (stats.mergedTriangleNotes > 0) {
            parts.push(
              `${stats.mergedTriangleNotes} merged triangle note${stats.mergedTriangleNotes === 1 ? '' : 's'}`,
            );
          }
          statusEl.textContent = `Cleaned redundant data: removed ${parts.join(', ')} (Ctrl+Z to undo)`;
        }
      } else if (action === 'insert-silence') {
        clearHoverState();
        insSilDescEl.textContent = `Insert silence immediately before frame ${playheadFrame}. Notes and events at or after frame ${playheadFrame} will shift forward.`;
        insSilUnitSelect.value = 'bars';
        insSilAmountInput.value = '1';
        refreshInsertSilenceDialog();
        insertSilenceDialog.showModal();
      } else if (action === 'write-ff1-rom') {
        clearHoverState();
        refreshRomDialog();
        romDialog.showModal();
      } else if (action === 'export-wav') {
        clearHoverState();
        wavLoopsInput.value = String(DEFAULT_WAV_LOOP_COUNT);
        wavFadeoutInput.value = String(DEFAULT_WAV_FADEOUT_SECONDS);
        wavTailInput.value = String(DEFAULT_WAV_FINITE_TAIL_SECONDS);
        wavBitrateSelect.value = String(DEFAULT_MP3_BITRATE_KBPS);
        wavOggQualitySelect.value = String(DEFAULT_OGG_VBR_QUALITY);
        wavUseMixCheck.checked = false;
        refreshWavDialog();
        wavDialog.showModal();
      }
    });
  }

  function formatWavSeconds(sec: number): string {
    if (sec >= 60) {
      const mins = Math.floor(sec / 60);
      const rem = sec - mins * 60;
      return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
    }
    return `${sec.toFixed(1)}s`;
  }

  function formatByteSize(bytes: number): string {
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  function readWavDialogOptions(): WavExportOptions | null {
    wavLoopsInput.classList.remove('is-invalid');
    wavFadeoutInput.classList.remove('is-invalid');
    wavTailInput.classList.remove('is-invalid');
    wavWarningEl.hidden = true;
    wavSubmitBtn.disabled = false;

    const song = getSong();
    const isLooping = song.loop !== null;

    wavLoopSection.hidden = !isLooping;
    wavFiniteSection.hidden = isLooping;
    wavDescEl.textContent = isLooping
      ? 'This song has a $D0 infinite loop. Choose how many full loop passes to play before fading out.'
      : 'This song plays through once and stops ($FF). Choose how much tail time to render after the final note event.';

    const hasAnyNotes = CHANNELS.some((ch) => song.tracks[ch].notes.length > 0);
    if (!hasAnyNotes) {
      wavSummaryEl.textContent = '';
      wavWarningEl.textContent = 'Cannot export an empty song — add at least one note first.';
      wavWarningEl.hidden = false;
      wavSubmitBtn.disabled = true;
      return null;
    }

    const snap = store.getSnapshot();
    if (snap.compileError) {
      wavSummaryEl.textContent = '';
      wavWarningEl.textContent = `Cannot export while song has a compile error: ${snap.compileError}`;
      wavWarningEl.hidden = false;
      wavSubmitBtn.disabled = true;
      return null;
    }

    let loopCount = DEFAULT_WAV_LOOP_COUNT;
    let fadeOutSeconds = DEFAULT_WAV_FADEOUT_SECONDS;
    let tailSeconds = DEFAULT_WAV_FINITE_TAIL_SECONDS;

    if (isLooping) {
      const rawLoops = wavLoopsInput.value.trim();
      const parsedLoops = Number.parseInt(rawLoops, 10);
      if (!/^\d+$/.test(rawLoops) || !Number.isFinite(parsedLoops) || parsedLoops < 1 || parsedLoops > 20) {
        wavLoopsInput.classList.add('is-invalid');
        wavSummaryEl.textContent = '';
        wavWarningEl.textContent = 'Loop Count must be an integer between 1 and 20.';
        wavWarningEl.hidden = false;
        wavSubmitBtn.disabled = true;
        return null;
      }
      loopCount = parsedLoops;

      const rawFade = wavFadeoutInput.value.trim();
      const parsedFade = Number.parseFloat(rawFade);
      if (rawFade.length === 0 || !Number.isFinite(parsedFade) || parsedFade < 0 || parsedFade > 60) {
        wavFadeoutInput.classList.add('is-invalid');
        wavSummaryEl.textContent = '';
        wavWarningEl.textContent = 'Fadeout length must be between 0 and 60 seconds.';
        wavWarningEl.hidden = false;
        wavSubmitBtn.disabled = true;
        return null;
      }
      fadeOutSeconds = parsedFade;
    } else {
      const rawTail = wavTailInput.value.trim();
      const parsedTail = Number.parseFloat(rawTail);
      if (rawTail.length === 0 || !Number.isFinite(parsedTail) || parsedTail < 0 || parsedTail > 30) {
        wavTailInput.classList.add('is-invalid');
        wavSummaryEl.textContent = '';
        wavWarningEl.textContent = 'Tail length must be between 0 and 30 seconds.';
        wavWarningEl.hidden = false;
        wavSubmitBtn.disabled = true;
        return null;
      }
      tailSeconds = parsedTail;
    }

    const channelGains = wavUseMixCheck.checked
      ? {
          sq1: CHANNEL_MODE_GAIN[song.channelModes.sq1],
          sq2: CHANNEL_MODE_GAIN[song.channelModes.sq2],
          tri: CHANNEL_MODE_GAIN[song.channelModes.tri],
        }
      : undefined;

    return {
      loopCount,
      fadeOutSeconds,
      tailSeconds,
      ...(channelGains ? { channelGains } : {}),
    };
  }

  function getExportSubmitLabel(fmt: string): string {
    if (fmt === 'mp3') return 'Export .mp3';
    if (fmt === 'ogg') return 'Export .ogg';
    return 'Export .wav';
  }

  function readSelectedOggQuality(): OggVbrQuality {
    const parsed = Number.parseInt(wavOggQualitySelect.value, 10);
    if (parsed === 0 || parsed === 2 || parsed === 4 || parsed === 6) {
      return parsed;
    }
    return DEFAULT_OGG_VBR_QUALITY;
  }

  function refreshWavDialog(): void {
    const fmt = wavFormatSelect.value;
    const isMp3 = fmt === 'mp3';
    const isOgg = fmt === 'ogg';
    wavBitrateWrap.hidden = !isMp3;
    wavOggQualityWrap.hidden = !isOgg;
    wavSubmitBtn.textContent = getExportSubmitLabel(fmt);

    const opts = readWavDialogOptions();
    if (!opts) return;

    const song = getSong();
    const est = estimateWavExportTiming(song, opts);
    const bitrate = (Number.parseInt(wavBitrateSelect.value, 10) || DEFAULT_MP3_BITRATE_KBPS) as Mp3BitrateKbps;
    const oggQ = readSelectedOggQuality();
    const estBytes = isMp3
      ? estimateMp3Bytes(est.totalSeconds, bitrate)
      : isOgg
        ? estimateOggBytes(est.totalSeconds, oggQ)
        : est.estimatedBytes;
    const sizeText = formatByteSize(estBytes);
    const formatTag = isMp3
      ? `44.1 kHz ${bitrate} kbps mono MP3`
      : isOgg
        ? `44.1 kHz q${oggQ} VBR mono OGG`
        : '44.1 kHz 16-bit mono WAV';

    if (est.hasInfiniteLoop) {
      const parts: string[] = [];
      if (est.introFrames > 0) {
        parts.push(`Intro ${formatWavSeconds(est.introSeconds)}`);
      }
      parts.push(`${opts.loopCount}\u00d7 Loop (${formatWavSeconds(est.loopBodySeconds)})`);
      if (est.fadeOutSeconds > 0) {
        parts.push(`${est.fadeOutSeconds.toFixed(1)}s fadeout`);
      }
      wavSummaryEl.textContent = `${parts.join(' + ')} = ${formatWavSeconds(est.totalSeconds)} (${formatTag}, ~${sizeText})`;
    } else {
      wavSummaryEl.textContent = `Song ${formatWavSeconds(est.fullVolumeSeconds)} + ${est.tailSeconds.toFixed(1)}s tail = ${formatWavSeconds(est.totalSeconds)} (${formatTag}, ~${sizeText})`;
    }
  }

  wavFormatSelect.addEventListener('change', refreshWavDialog);
  wavBitrateSelect.addEventListener('change', refreshWavDialog);
  wavOggQualitySelect.addEventListener('change', refreshWavDialog);
  wavLoopsInput.addEventListener('input', refreshWavDialog);
  wavLoopsInput.addEventListener('change', refreshWavDialog);
  wavFadeoutInput.addEventListener('input', refreshWavDialog);
  wavFadeoutInput.addEventListener('change', refreshWavDialog);
  wavTailInput.addEventListener('input', refreshWavDialog);
  wavTailInput.addEventListener('change', refreshWavDialog);
  wavUseMixCheck.addEventListener('change', refreshWavDialog);
  wavCancelBtn.addEventListener('click', () => wavDialog.close());

  wavForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const opts = readWavDialogOptions();
    if (!opts) return;

    const fmt = wavFormatSelect.value;
    const song = getSong();
    const safeName = (song.title || 'ff1-song')
      .replace(/[^a-z0-9_-]+/gi, '_')
      .toLowerCase();

    wavSubmitBtn.disabled = true;
    wavSubmitBtn.textContent = fmt === 'wav' ? 'Exporting\u2026' : 'Encoding\u2026';

    const renderPromise =
      fmt === 'wav'
        ? Promise.resolve().then(() => {
            const res = renderSongToWav(song, opts);
            return {
              bytes: res.wavBytes,
              mimeType: 'audio/wav',
              fileName: `${safeName}.wav`,
              filterName: 'WAV Audio',
              extensions: ['wav'] as readonly string[],
              totalSeconds: res.totalSeconds,
            };
          })
        : fmt === 'ogg'
          ? renderSongToOgg(song, { ...opts, vbrQuality: readSelectedOggQuality() }).then((res) => ({
              bytes: res.oggBytes,
              mimeType: 'audio/ogg',
              fileName: `${safeName}.ogg`,
              filterName: 'OGG Vorbis Audio',
              extensions: ['ogg'] as readonly string[],
              totalSeconds: res.totalSeconds,
            }))
          : renderSongToMp3(song, {
              ...opts,
              bitrateKbps: (Number.parseInt(wavBitrateSelect.value, 10) || DEFAULT_MP3_BITRATE_KBPS) as Mp3BitrateKbps,
            }).then((res) => ({
              bytes: res.mp3Bytes,
              mimeType: 'audio/mpeg',
              fileName: `${safeName}.mp3`,
              filterName: 'MP3 Audio',
              extensions: ['mp3'] as readonly string[],
              totalSeconds: res.totalSeconds,
            }));

    void renderPromise
      .then(async (result) => {
        const saved = await saveExportFile({
          fileName: result.fileName,
          mimeType: result.mimeType,
          bytes: result.bytes,
          filterName: result.filterName,
          extensions: result.extensions,
        });
        if (!saved.saved) return;
        wavDialog.close();
        statusEl.classList.remove('is-error');
        statusEl.textContent = `Exported ${saved.savedPath ?? result.fileName} (${formatWavSeconds(result.totalSeconds)}, ${formatByteSize(result.bytes.length)})`;
      })
      .catch((err: unknown) => {
        wavWarningEl.textContent = err instanceof Error ? err.message : String(err);
        wavWarningEl.hidden = false;
      })
      .finally(() => {
        wavSubmitBtn.disabled = false;
        wavSubmitBtn.textContent = getExportSubmitLabel(wavFormatSelect.value);
      });
  });

  romPickBtn.addEventListener('click', () => {
    romFileInput.value = '';
    romFileInput.click();
  });

  romFileInput.addEventListener('change', () => {
    const file = romFileInput.files?.[0];
    if (!file) return;
    void file.arrayBuffer().then((buf) => {
      try {
        const bytes = new Uint8Array(buf);
        cachedBaseRom = saveBaseRomToLocalStorage(bytes, file.name);
        refreshRomDialog();
      } catch (err) {
        romStatusEl.hidden = false;
        romStatusEl.classList.add('is-error');
        romStatusEl.textContent = err instanceof Error ? err.message : String(err);
      }
    });
  });

  romClearBtn.addEventListener('click', () => {
    clearBaseRomFromLocalStorage();
    cachedBaseRom = null;
    refreshRomDialog();
  });

  romCancelBtn.addEventListener('click', () => romDialog.close());

  romDownloadBtn.addEventListener('click', () => {
    if (!cachedBaseRom) return;
    romDownloadBtn.disabled = true;
    const baseBytes = cachedBaseRom.bytes;
    void Promise.resolve()
      .then(async () => {
        const song = getSong();
        const result = patchFf1RomWithSong(baseBytes, song, { optimize: true });
        const safeName = (song.title || 'ff1-custom-music')
          .replace(/[^a-z0-9_-]+/gi, '_')
          .toLowerCase();
        const fileName = `${safeName}.nes`;
        const saved = await saveExportFile({
          fileName,
          mimeType: 'application/octet-stream',
          bytes: result.patchedRom,
          filterName: 'NES ROM',
          extensions: ['nes'],
        });
        if (!saved.saved) return;
        romDialog.close();
        statusEl.classList.remove('is-error');
        statusEl.textContent = `Saved patched ROM to ${saved.savedPath ?? fileName}`;
      })
      .catch((err: unknown) => {
        romStatusEl.hidden = false;
        romStatusEl.classList.add('is-error');
        romStatusEl.textContent = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        romDownloadBtn.disabled = !cachedBaseRom;
      });
  });

  function onDocumentMouseDown(e: MouseEvent): void {
    if (!utilitiesMenu.hidden && !utilitiesDropdown.contains(e.target as Node | null)) {
      setUtilitiesMenuOpen(false);
    }
  }

  copyBtn.addEventListener('click', copySelectedNotes);
  copyEnvelopesBtn.addEventListener('click', copySelectedEnvelopes);
  pasteBtn.addEventListener('click', pasteAtPlayhead);
  undoBtn.addEventListener('click', () => store.undo());
  redoBtn.addEventListener('click', () => store.redo());

  barFromSelBtn.addEventListener('click', () => {
    const notes = getSong().tracks[activeChannel].notes.filter((n) => selectedNoteIds.has(n.id));
    store.setBarFramesFromSelection(notes, playheadFrame);
  });

  barFramesInput.addEventListener('change', () => {
    const val = Number.parseInt(barFramesInput.value, 10);
    if (Number.isFinite(val)) store.setBarFrames(val, playheadFrame);
  });

  barOffsetInput.addEventListener('change', () => {
    const val = Number.parseInt(barOffsetInput.value, 10);
    if (Number.isFinite(val)) store.setBarOffsetFrames(val, playheadFrame);
  });

  barSubdivisionsInput.addEventListener('change', () => {
    const val = Number.parseInt(barSubdivisionsInput.value, 10);
    if (Number.isFinite(val)) store.setBarSubdivisions(val, playheadFrame);
  });

  barBeatUnitSelect.addEventListener('change', () => {
    const val = Number.parseInt(barBeatUnitSelect.value, 10);
    if (Number.isFinite(val)) store.setBarBeatUnit(val, playheadFrame);
  });

  const MIN_ZOOM_PX = 0.45;
  const MAX_ZOOM_PX = 32;
  const ZOOM_STEP_LEVELS = [0.45, 0.65, 0.9, 1.25, 1.75, 2.5, 3.5, 4.5, 6, 8, 10.5, 14, 18, 24, 32] as const;

  function applyZoom(nextPxPerFrame: number, mouseAnchorX?: number): void {
    const clampedPx = Math.max(MIN_ZOOM_PX, Math.min(MAX_ZOOM_PX, nextPxPerFrame));
    const viewW = rollWrap.clientWidth || 600;
    const prevPlayheadX = frameToX(playheadFrame, scrollX, pxPerFrame);

    if (mouseAnchorX !== undefined) {
      const frameUnderMouse = xToFrame(mouseAnchorX, scrollX, pxPerFrame);
      pxPerFrame = clampedPx;
      scrollX = Math.max(0, frameUnderMouse * pxPerFrame - mouseAnchorX);

      // Keep playhead within the resulting viewport if mouse-anchored zoom would push it out
      const newPlayheadX = frameToX(playheadFrame, scrollX, pxPerFrame);
      if (newPlayheadX < 24) {
        scrollX = Math.max(0, playheadFrame * pxPerFrame - 24);
      } else if (newPlayheadX > viewW - 24) {
        scrollX = Math.max(0, playheadFrame * pxPerFrame - (viewW - 24));
      }
    } else {
      // Anchor zoom on the playhead's current on-screen X (or ~35% from left if it was offscreen)
      const anchorX =
        prevPlayheadX >= 24 && prevPlayheadX <= viewW - 24 ? prevPlayheadX : viewW * 0.35;
      pxPerFrame = clampedPx;
      scrollX = Math.max(0, playheadFrame * pxPerFrame - anchorX);
    }

    zoomSlider.value = String(pxPerFrame);
    redrawAll();
  }

  zoomSlider.addEventListener('input', () => {
    applyZoom(Number(zoomSlider.value));
  });

  for (const btn of zoomStepBtns) {
    btn.addEventListener('click', () => {
      const dir = Number(btn.dataset.zoomStep);
      if (dir < 0) {
        const lower = [...ZOOM_STEP_LEVELS].reverse().find((lvl) => lvl < pxPerFrame - 0.02);
        applyZoom(lower ?? MIN_ZOOM_PX);
      } else {
        const higher = ZOOM_STEP_LEVELS.find((lvl) => lvl > pxPerFrame + 0.02);
        applyZoom(higher ?? MAX_ZOOM_PX);
      }
    });
  }

  for (const btn of toolBtns) {
    btn.addEventListener('click', () => setActiveTool(btn.dataset.tool as EditorTool));
  }

  lengthModeToggleBtn.addEventListener('click', () => {
    lengthDisplayMode = lengthDisplayMode === 'frames' ? 'relative' : 'frames';
    try {
      window.localStorage.setItem(LENGTH_MODE_STORAGE_KEY, lengthDisplayMode);
    } catch {
      // Ignore storage errors.
    }
    syncLengthModeButton();
    rebuildLengthButtons(true);
  });

  // Channel sidebar controls
  container.querySelectorAll<HTMLButtonElement>('[data-active-channel]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveChannel(btn.dataset.activeChannel as ChannelId));
  });

  container.querySelectorAll<HTMLButtonElement>('[data-ch-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [ch, mode] = btn.dataset.chMode!.split(':') as [ChannelId, ChannelMode];
      store.setChannelMode(ch, mode);
    });
  });

  function getSongEndFrame(song: Song): number {
    let maxEnd = song.loop ? song.loop.endFrame : 0;
    for (const fl of song.finiteLoops) {
      if (fl.endFrame > maxEnd) maxEnd = fl.endFrame;
    }
    for (const ch of CHANNELS) {
      for (const n of song.tracks[ch].notes) {
        const end = n.startFrame + n.durationFrames;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return maxEnd;
  }

  function getMaxPlayheadFrame(song: Song): number {
    const songEnd = getSongEndFrame(song);
    const endBar = getBarSectionAtFrame(song.barEvents, songEnd).barFrames;
    return songEnd + endBar * 2;
  }

  function seekToTimelineFrame(targetFrame: number, updateAnchor = true): void {
    const song = getSong();
    const songEnd = getSongEndFrame(song);
    const maxFrame = getMaxPlayheadFrame(song);
    const clamped = Math.max(0, Math.min(maxFrame, Math.round(targetFrame)));

    if (updateAnchor) {
      playAnchorTimelineFrame = clamped;
      playAnchorScrollX = scrollX;
    }

    if (clamped < songEnd && store.getSnapshot().compiled !== null && transport.getState().loaded) {
      pastEndPlayhead = null;
      transport.seekToFrame(timelineFrameToEngineFrame(clamped, song.finiteLoops));
    } else {
      // At/past playable data OR while the song has a compile error (transport not loaded):
      // update the visual playhead directly so scrubbing, stepping, and pasting always work.
      pastEndPlayhead = clamped;
      if (transport.getState().status === 'playing') {
        transport.pause();
      }
      playheadFrame = clamped;
      playheadReadout.textContent = `${playheadFrame}f (${(playheadFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
      syncBarSectionInputs();
      rebuildLengthButtons();
      redrawAll();
    }
  }

  function seekPlayheadAndKeepInView(targetFrame: number, alignFraction?: number): void {
    const song = getSong();
    const clamped = Math.max(0, Math.min(getMaxPlayheadFrame(song), Math.round(targetFrame)));
    const viewW = rollWrap.clientWidth || 600;
    const nextPx = frameToX(clamped, scrollX, pxPerFrame);

    if (alignFraction !== undefined) {
      scrollX = Math.max(0, clamped * pxPerFrame - viewW * alignFraction);
    } else if (nextPx < 20) {
      scrollX = Math.max(0, clamped * pxPerFrame - 20);
    } else if (nextPx > viewW - 20) {
      scrollX = Math.max(0, clamped * pxPerFrame - (viewW - 20));
    }

    seekToTimelineFrame(clamped);
  }

  function stepPlayheadByBar(direction: -1 | 1): void {
    const song = getSong();
    const nextFrame = stepToAdjacentBarLine(song.barEvents, playheadFrame, direction);
    seekPlayheadAndKeepInView(nextFrame);
  }

  // Compact Transport
  seekStartBtn.addEventListener('click', () => {
    auditioner.stop();
    seekPlayheadAndKeepInView(0, 0);
  });

  prevBarBtn.addEventListener('click', () => {
    stepPlayheadByBar(-1);
  });

  function returnPlayheadToAnchor(): void {
    const viewW = rollWrap.clientWidth || 600;
    const currentAnchorX = frameToX(playAnchorTimelineFrame, scrollX, pxPerFrame);
    if (currentAnchorX < 0 || currentAnchorX > viewW) {
      const savedAnchorX = frameToX(playAnchorTimelineFrame, playAnchorScrollX, pxPerFrame);
      if (savedAnchorX >= 0 && savedAnchorX <= viewW) {
        scrollX = playAnchorScrollX;
      } else {
        scrollX = Math.max(0, playAnchorTimelineFrame * pxPerFrame - viewW * 0.15);
      }
    }
    seekToTimelineFrame(playAnchorTimelineFrame, false);
  }

  togglePlayBtn.addEventListener('click', () => {
    auditioner.stop();
    if (transport.getState().status === 'playing') {
      transport.pause();
      if (returnOnPauseCheck.checked) {
        returnPlayheadToAnchor();
      }
    } else {
      if (!store.getSnapshot().compiled) return;
      if (pastEndPlayhead !== null) {
        pastEndPlayhead = null;
        playAnchorTimelineFrame = 0;
        playAnchorScrollX = 0;
        scrollX = 0;
        transport.seekToFrame(0);
      } else {
        playAnchorTimelineFrame = playheadFrame;
        playAnchorScrollX = scrollX;
      }
      if (!transport.getState().loaded) syncTransportFromStore();
      void transport.play();
    }
  });

  nextBarBtn.addEventListener('click', () => {
    stepPlayheadByBar(1);
  });

  seekEndBtn.addEventListener('click', () => {
    auditioner.stop();
    const endFrame = getSongEndFrame(getSong());
    seekPlayheadAndKeepInView(endFrame, endFrame === 0 ? 0 : 0.75);
  });

  speedSelect.addEventListener('change', () => {
    transport.setSpeed(Number(speedSelect.value));
  });

  // Collapsible 2nd toolbar row toggled via bottom-center V chevron handle (persisted in localStorage)
  function setEventsDrawerExpanded(expanded: boolean): void {
    eventsToolbarRow.hidden = !expanded;
    toggleEventsRowBtn.setAttribute('aria-expanded', String(expanded));
    toggleEventsRowBtn.classList.toggle('is-expanded', expanded);
    toggleEventsRowBtn.title = expanded
      ? 'Hide event insert buttons'
      : 'Show event insert buttons';
  }

  try {
    setEventsDrawerExpanded(window.localStorage.getItem(EVENTS_DRAWER_STORAGE_KEY) === '1');
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }

  toggleEventsRowBtn.addEventListener('click', () => {
    const nextExpanded = Boolean(eventsToolbarRow.hidden);
    setEventsDrawerExpanded(nextExpanded);
    try {
      window.localStorage.setItem(EVENTS_DRAWER_STORAGE_KEY, nextExpanded ? '1' : '0');
    } catch {
      // Ignore storage errors.
    }
  });

  for (const btn of insertEventBtns) {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.insertEvent;
      if (kind === 'tempo') {
        playbackDialog.openInsert(playheadFrame, 'tempo', getSelectionBounds());
      } else if (kind === 'bar') {
        playbackDialog.openInsert(playheadFrame, 'bar', getSelectionBounds());
      } else if (kind === 'loop') {
        playbackDialog.openInsert(playheadFrame, 'loop', getSelectionBounds());
      } else if (kind === 'sq1-env') {
        envelopeDialog.open({ channel: 'sq1', frame: playheadFrame });
      } else if (kind === 'sq2-env') {
        envelopeDialog.open({ channel: 'sq2', frame: playheadFrame });
      }
    });
  }

  // Horizontal scrollbar sync (pause Follow auto-scroll while dragging the scrollbar thumb)
  hscrollContainer.addEventListener('pointerdown', () => {
    draggingHScroll = true;
  });
  hscrollContainer.addEventListener('mousedown', () => {
    draggingHScroll = true;
  });
  hscrollContainer.addEventListener('scrollend', () => {
    draggingHScroll = false;
  });
  hscrollContainer.addEventListener('scroll', () => {
    if (syncingHScroll) return;
    scrollX = hscrollContainer.scrollLeft;
    redrawAll();
  });

  /** Snaps a ruler X coordinate to the nearest bar line across all sections if within 10px. */
  function snapPlayheadToBarLine(canvasX: number, bypassSnap: boolean): number {
    const rawFrame = Math.max(0, xToFrame(canvasX, scrollX, pxPerFrame));
    if (bypassSnap) return Math.round(rawFrame);

    const nearestBarFrame = findNearestBarLineFrame(getSong().barEvents, rawFrame);
    const distPx = Math.abs(frameToX(nearestBarFrame, scrollX, pxPerFrame) - canvasX);
    return distPx <= 10 ? nearestBarFrame : Math.round(rawFrame);
  }

  // ---- Events Canvas (Playhead Ruler + 3 Song Event lanes) ----
  eventsCanvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const rect = eventsCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (y < RULER_HEIGHT) {
      drag = { kind: 'scrub-playhead' };
      const targetTimelineFrame = snapPlayheadToBarLine(x, e.altKey);
      seekToTimelineFrame(targetTimelineFrame);
      return;
    }

    const rowIdx = Math.floor((y - RULER_HEIGHT) / EVENT_ROW_HEIGHT);
    const lane: 'playback' | SquareChannelId =
      rowIdx === 0 ? 'playback' : rowIdx === 1 ? 'sq1' : 'sq2';

    // Check chips top-down (last drawn = highest visual priority, e.g. Tempo chip over Loop bar).
    // Holding Shift bypasses chip hit-testing so you can insert a new event right next to an existing chip.
    let hit: EventChipHit | null = null;
    if (!e.shiftKey) {
      for (let i = eventHits.length - 1; i >= 0; i--) {
        const h = eventHits[i];
        if (h.lane === lane && x >= h.x && x <= h.x + h.width) {
          hit = h;
          break;
        }
      }
    }

    const rawEventFrame = Math.max(0, xToFrame(x, scrollX, pxPerFrame));
    const snappedFrame = hit
      ? hit.frame
      : pxPerFrame >= 14 || e.altKey
        ? Math.round(rawEventFrame)
        : snapFrameForInsert(rawEventFrame, true);

    if (lane === 'playback') {
      clearHoverState();
      if (hit) {
        playbackDialog.openEdit(hit);
      } else {
        playbackDialog.openInsert(snappedFrame, 'tempo', getSelectionBounds());
      }
    } else {
      clearHoverState();
      envelopeDialog.open({
        channel: lane,
        frame: snappedFrame,
        existing:
          hit && (hit.kind === 'pattern' || hit.kind === 'speed')
            ? { frame: hit.frame, kind: hit.kind, value: hit.value }
            : null,
      });
    }
  });

  // ---- Sideways Piano Keyboard Canvas ----
  keyboardCanvas.addEventListener('mousemove', (e) => {
    const rect = keyboardCanvas.getBoundingClientRect();
    const pitch = rowYToPitch(e.clientY - rect.top + scrollY);
    if (pitch !== hoveredKeyPitch) {
      hoveredKeyPitch = pitch;
      cursorReadout.textContent = `${formatPitchName(pitch)} (${activeChannel.toUpperCase()})`;
      redrawAll();
    }
  });

  keyboardCanvas.addEventListener('mouseleave', () => {
    hoveredKeyPitch = null;
    redrawAll();
  });

  keyboardCanvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const rect = keyboardCanvas.getBoundingClientRect();
    const pitch = rowYToPitch(e.clientY - rect.top + scrollY);
    if (isPitchInRange(activeChannel, pitch)) {
      void auditioner.play(activeChannel, pitch, 260);
    }
  });

  keyboardCanvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      scrollY += e.deltaY;
      clampScroll();
      const rect = keyboardCanvas.getBoundingClientRect();
      const pitch = rowYToPitch(e.clientY - rect.top + scrollY);
      hoveredKeyPitch = pitch;
      cursorReadout.textContent = `${formatPitchName(pitch)} (${activeChannel.toUpperCase()})`;
      redrawAll();
    },
    { passive: false },
  );

  function stopMarqueeAutoScroll(): void {
    if (autoScrollRafId !== null) {
      window.cancelAnimationFrame(autoScrollRafId);
      autoScrollRafId = null;
    }
  }

  function updateMarqueeFromClientPoint(): void {
    if (drag.kind !== 'marquee') return;
    const rect = rollCanvas.getBoundingClientRect();
    const x = dragClientX - rect.left;
    const y = dragClientY - rect.top;
    const rawFrame = xToFrame(x, scrollX, pxPerFrame);
    const pitch = rowYToPitch(y + scrollY);
    hoveredRollPitch = pitch;
    marquee = {
      startFrame: drag.startFrame,
      endFrame: rawFrame,
      minPitch: Math.min(drag.startPitch, pitch),
      maxPitch: Math.max(drag.startPitch, pitch),
    };
  }

  function stepMarqueeAutoScroll(ts: number): void {
    if (drag.kind !== 'marquee') {
      autoScrollRafId = null;
      return;
    }
    const dt = autoScrollLastTs > 0 ? Math.min(0.05, Math.max(0, (ts - autoScrollLastTs) / 1000)) : 0;
    autoScrollLastTs = ts;

    if (dt > 0) {
      const rect = rollCanvas.getBoundingClientRect();
      const x = dragClientX - rect.left;
      const y = dragClientY - rect.top;
      const prevX = scrollX;
      const prevY = scrollY;

      const edgeY = 28;
      if (y < edgeY) {
        const over = edgeY - y;
        scrollY -= Math.min(720, 80 + over * 6.5) * dt;
      } else if (y > rect.height - edgeY) {
        const over = y - (rect.height - edgeY);
        scrollY += Math.min(720, 80 + over * 6.5) * dt;
      }

      const edgeX = 32;
      if (x < edgeX) {
        const over = edgeX - x;
        scrollX -= Math.min(900, 100 + over * 8) * dt;
      } else if (x > rect.width - edgeX) {
        const over = x - (rect.width - edgeX);
        scrollX += Math.min(900, 100 + over * 8) * dt;
      }

      clampScroll();
      if (scrollX !== prevX || scrollY !== prevY) {
        updateMarqueeFromClientPoint();
        redrawAll();
      }
    }

    autoScrollRafId = window.requestAnimationFrame(stepMarqueeAutoScroll);
  }

  function startMarqueeSelection(
    startFrame: number,
    startPitch: number,
    clientX: number,
    clientY: number,
  ): void {
    dragClientX = clientX;
    dragClientY = clientY;
    drag = { kind: 'marquee', startFrame, startPitch };
    marquee = {
      startFrame,
      endFrame: startFrame,
      minPitch: startPitch,
      maxPitch: startPitch,
    };
    stopMarqueeAutoScroll();
    autoScrollLastTs = 0;
    autoScrollRafId = window.requestAnimationFrame(stepMarqueeAutoScroll);
    redrawAll();
  }

  // ---- Piano Roll Canvas Interactions ----
  rollCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

  rollCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      // Zoom horizontally anchored around mouse cursor while keeping the playhead in view
      const rect = rollCanvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      applyZoom(pxPerFrame * factor, mouseX);
      return;
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      scrollX += delta;
    } else {
      scrollY += e.deltaY;
    }
    redrawAll();
  }, { passive: false });

  rollCanvas.addEventListener('mousedown', (e) => {
    const rect = rollCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const rawFrame = xToFrame(x, scrollX, pxPerFrame);
    const pitch = rowYToPitch(y + scrollY);

    // Middle-click drag pans both axes
    if (e.button === 1) {
      e.preventDefault();
      drag = {
        kind: 'pan',
        startClientX: e.clientX,
        startClientY: e.clientY,
        origScrollX: scrollX,
        origScrollY: scrollY,
      };
      return;
    }

    // Right-click deletes active-channel note immediately
    if (e.button === 2) {
      const hit = hitTestActiveNote(x, y);
      if (hit) {
        selectedNoteIds.delete(hit.note.id);
        store.deleteNotes(activeChannel, new Set([hit.note.id]));
      }
      return;
    }

    if (e.button !== 0) return;

    // Shift + Drag anywhere starts a box selection marquee
    if (e.shiftKey && activeTool === 'insert') {
      selectedNoteIds.clear();
      syncSelectionButtons();
      startMarqueeSelection(rawFrame, pitch, e.clientX, e.clientY);
      return;
    }

    const hit = hitTestActiveNote(x, y);

    if (activeTool === 'erase') {
      drag = { kind: 'erase-drag' };
      if (hit) {
        selectedNoteIds.delete(hit.note.id);
        hoveredEraseNoteId = null;
        store.deleteNotes(activeChannel, new Set([hit.note.id]));
      }
      return;
    }

    if (activeTool === 'select') {
      if (hit) {
        if (e.shiftKey) {
          if (selectedNoteIds.has(hit.note.id)) selectedNoteIds.delete(hit.note.id);
          else selectedNoteIds.add(hit.note.id);
        } else if (!selectedNoteIds.has(hit.note.id)) {
          selectedNoteIds = new Set([hit.note.id]);
        }
        syncSelectionButtons();
        if (hit.onRightEdge) {
          drag = {
            kind: 'resize-note',
            noteId: hit.note.id,
            startFrame: hit.note.startFrame,
            originalDuration: hit.note.durationFrames,
            previewDuration: hit.note.durationFrames,
            targetIds: new Set(selectedNoteIds),
          };
        } else {
          drag = {
            kind: 'move-notes',
            anchorFrame: snapFrameForInsert(rawFrame, e.altKey),
            anchorPitch: pitch,
            deltaFrames: 0,
            deltaPitch: 0,
          };
        }
        redrawAll();
      } else {
        if (!e.shiftKey) selectedNoteIds.clear();
        syncSelectionButtons();
        startMarqueeSelection(rawFrame, pitch, e.clientX, e.clientY);
      }
      return;
    }

    // Insert tool
    if (hit) {
      selectedNoteIds = new Set([hit.note.id]);
      syncSelectionButtons();
      selectedDuration = snapToValidDuration(hit.note.durationFrames, getActiveTempo());
      rebuildLengthButtons();
      if (isPitchInRange(activeChannel, hit.note.pitch)) {
        void auditioner.play(activeChannel, hit.note.pitch, 260);
      }
      if (hit.onRightEdge) {
        drag = {
          kind: 'resize-note',
          noteId: hit.note.id,
          startFrame: hit.note.startFrame,
          originalDuration: hit.note.durationFrames,
          previewDuration: hit.note.durationFrames,
          targetIds: new Set([hit.note.id]),
        };
      } else {
        drag = {
          kind: 'move-notes',
          anchorFrame: snapFrameForInsert(rawFrame, e.altKey),
          anchorPitch: pitch,
          deltaFrames: 0,
          deltaPitch: 0,
        };
      }
      redrawAll();
      return;
    }

    // Insert new note on active channel (previewed non-destructively until mouseup)
    const song = getSong();
    if (song.channelModes[activeChannel] !== 'enabled' || !isPitchInRange(activeChannel, pitch)) {
      return;
    }

    const startFrame = snapFrameForInsert(rawFrame, e.altKey);
    const previewId = '__preview_insert__';
    selectedNoteIds = new Set([previewId]);
    syncSelectionButtons();
    hoverInsert = null;
    drag = {
      kind: 'insert-drag',
      noteId: previewId,
      startFrame,
      pitch,
      previewDuration: selectedDuration,
      startClientX: e.clientX,
      hasDragged: false,
    };
    redrawAll();

    if (transport.getState().status !== 'playing') {
      void auditioner.play(activeChannel, pitch, 180);
    }
  });

  function onWindowMouseMove(e: MouseEvent): void {
    // Do not highlight keys, ghost notes, or erase targets while any modal dialog is open.
    if (isAnyModalOpen()) {
      clearHoverState();
      return;
    }

    // If a mouseup was missed (e.g. across a window switch or native scrollbar capture), clear drag state.
    if (draggingHScroll && e.buttons === 0) {
      draggingHScroll = false;
    }
    if (drag.kind !== 'none' && e.buttons === 0) {
      onWindowMouseUp();
    }

    const rect = rollCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const rawFrame = xToFrame(x, scrollX, pxPerFrame);
    const pitch = rowYToPitch(y + scrollY);

    if (drag.kind === 'scrub-playhead') {
      const evRect = eventsCanvas.getBoundingClientRect();
      const targetTimelineFrame = snapPlayheadToBarLine(e.clientX - evRect.left, e.altKey);
      seekToTimelineFrame(targetTimelineFrame);
      return;
    }

    if (drag.kind === 'pan') {
      scrollX = drag.origScrollX - (e.clientX - drag.startClientX);
      scrollY = drag.origScrollY - (e.clientY - drag.startClientY);
      redrawAll();
      return;
    }

    if (drag.kind === 'insert-drag') {
      const range = CHANNEL_PITCH_RANGE[activeChannel];
      const nextPitch = Math.max(range.min, Math.min(range.max, pitch));
      let nextDrag = drag;
      let changed = false;

      if (nextPitch !== nextDrag.pitch) {
        nextDrag = { ...nextDrag, pitch: nextPitch };
        changed = true;
        cursorReadout.textContent = `${formatPitchName(nextPitch)} | Frame ${nextDrag.startFrame} (${(nextDrag.startFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
        if (transport.getState().status !== 'playing') {
          void auditioner.play(activeChannel, nextPitch, 140);
        }
      }

      // Require a deliberate horizontal drag (>= 6px) before resizing a freshly inserted note,
      // preventing window-focus synthetic mousemove events or vertical pitch dragging from shrinking it.
      if (!nextDrag.hasDragged && Math.abs(e.clientX - nextDrag.startClientX) >= 6) {
        nextDrag = { ...nextDrag, hasDragged: true };
      }

      if (nextDrag.hasDragged) {
        const song = getSong();
        const tempo = getTempoAtFrame(song.tempoEvents, nextDrag.startFrame);
        const rawDur = Math.max(1, rawFrame - nextDrag.startFrame);
        const snappedDur = snapToValidDuration(rawDur, tempo);
        if (snappedDur !== nextDrag.previewDuration) {
          nextDrag = { ...nextDrag, previewDuration: snappedDur };
          selectedDuration = snappedDur;
          rebuildLengthButtons();
          changed = true;
        }
      }

      drag = nextDrag;
      if (changed) {
        redrawAll();
      }
      return;
    }

    if (drag.kind === 'resize-note') {
      const song = getSong();
      const tempo = getTempoAtFrame(song.tempoEvents, drag.startFrame);
      const rawDur = Math.max(1, rawFrame - drag.startFrame);
      const snappedDur = snapToValidDuration(rawDur, tempo);
      if (snappedDur !== drag.previewDuration) {
        drag = { ...drag, previewDuration: snappedDur };
        selectedDuration = snappedDur;
        rebuildLengthButtons();
        redrawAll();
      }
      return;
    }

    if (drag.kind === 'move-notes') {
      const snappedFrame = snapFrameForInsert(rawFrame, e.altKey);
      const nextDf = snappedFrame - drag.anchorFrame;
      const nextDp = pitch - drag.anchorPitch;
      hoveredRollPitch = pitch;
      if (nextDf !== drag.deltaFrames || nextDp !== drag.deltaPitch) {
        const pitchChanged = nextDp !== drag.deltaPitch;
        drag = { ...drag, deltaFrames: nextDf, deltaPitch: nextDp };
        redrawAll();
        if (
          pitchChanged &&
          transport.getState().status !== 'playing' &&
          isPitchInRange(activeChannel, pitch)
        ) {
          void auditioner.play(activeChannel, pitch, 140);
        }
      }
      return;
    }

    if (drag.kind === 'marquee') {
      dragClientX = e.clientX;
      dragClientY = e.clientY;
      updateMarqueeFromClientPoint();
      redrawAll();
      return;
    }

    if (drag.kind === 'erase-drag') {
      const pitchChanged = hoveredRollPitch !== pitch;
      hoveredRollPitch = pitch;
      const hit = hitTestActiveNote(x, y);
      if (hit) {
        selectedNoteIds.delete(hit.note.id);
        hoveredEraseNoteId = null;
        store.deleteNotes(activeChannel, new Set([hit.note.id]));
      } else if (pitchChanged) {
        redrawAll();
      }
      return;
    }

    // Idle hover over piano roll -> show valid-insert preview, erase target outline, & cursor readout
    const insideRoll =
      e.target === rollCanvas && x >= 0 && y >= 0 && x <= rect.width && y <= rect.height;
    if (!insideRoll) {
      if (hoverInsert !== null || hoveredEraseNoteId !== null || hoveredRollPitch !== null) {
        hoverInsert = null;
        hoveredEraseNoteId = null;
        hoveredRollPitch = null;
        redrawAll();
      }
      if (activeTool === 'select') {
        cursorReadout.textContent = '';
      }
      return;
    }

    const snappedFrame = snapFrameForInsert(rawFrame, e.altKey);
    const inRange = isPitchInRange(activeChannel, pitch);

    if (activeTool === 'insert' && getSong().channelModes[activeChannel] === 'enabled' && inRange) {
      cursorReadout.textContent = `${formatPitchName(pitch)} | Frame ${snappedFrame} (${(snappedFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
      hoveredEraseNoteId = null;
      hoveredRollPitch = pitch;
      const hit = hitTestActiveNote(x, y);
      if (hit) {
        rollCanvas.style.cursor = hit.onRightEdge ? 'ew-resize' : 'grab';
        hoverInsert = null;
      } else {
        // Use the custom insert SVG cursor defined via CSS for data-tool="insert"
        rollCanvas.style.cursor = '';
        const song = getSong();
        const valid = isValidInsertFrame(song.tracks[activeChannel].notes, snappedFrame, song.tempoEvents);
        hoverInsert = {
          frame: snappedFrame,
          durationFrames: selectedDuration,
          pitch,
          valid,
        };
      }
      redrawAll();
    } else if (activeTool === 'erase') {
      cursorReadout.textContent = `${formatPitchName(pitch)} | Frame ${snappedFrame} (${(snappedFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
      rollCanvas.style.cursor = '';
      hoverInsert = null;
      const hit = hitTestActiveNote(x, y);
      const nextEraseId = hit ? hit.note.id : null;
      const pitchChanged = hoveredRollPitch !== pitch;
      hoveredRollPitch = pitch;
      if (nextEraseId !== hoveredEraseNoteId || pitchChanged) {
        hoveredEraseNoteId = nextEraseId;
        redrawAll();
      }
    } else if (activeTool === 'select') {
      // Select tool: show start frame, note name, and length of the note being hovered over,
      // and highlight the current row's note name on the sideways piano keyboard.
      const hit = hitTestActiveNote(x, y);
      if (hit) {
        const n = hit.note;
        cursorReadout.textContent = `${formatPitchName(n.pitch)} | Start ${n.startFrame}f (${(n.startFrame / NTSC_FRAME_RATE).toFixed(2)}s) | Len ${n.durationFrames}f`;
        rollCanvas.style.cursor = hit.onRightEdge ? 'ew-resize' : '';
      } else {
        cursorReadout.textContent = '';
        rollCanvas.style.cursor = '';
      }
      const pitchChanged = hoveredRollPitch !== pitch;
      hoveredRollPitch = pitch;
      if (hoverInsert !== null || hoveredEraseNoteId !== null || pitchChanged) {
        hoverInsert = null;
        hoveredEraseNoteId = null;
        redrawAll();
      }
    } else {
      cursorReadout.textContent = `${formatPitchName(pitch)} | Frame ${snappedFrame} (${(snappedFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
      rollCanvas.style.cursor = '';
      if (hoverInsert !== null || hoveredEraseNoteId !== null || hoveredRollPitch !== null) {
        hoverInsert = null;
        hoveredEraseNoteId = null;
        hoveredRollPitch = null;
        redrawAll();
      }
    }
  }

  function onWindowMouseUp(): void {
    draggingHScroll = false;
    if (draggingRangeSlider) {
      draggingRangeSlider.blur();
      draggingRangeSlider = null;
    }
    stopMarqueeAutoScroll();
    const finished = drag;
    drag = { kind: 'none' };

    if (finished.kind === 'marquee' && marquee) {
      const fMin = Math.min(marquee.startFrame, marquee.endFrame);
      const fMax = Math.max(marquee.startFrame, marquee.endFrame);
      const song = getSong();
      if (song.channelModes[activeChannel] === 'enabled') {
        for (const n of song.tracks[activeChannel].notes) {
          const nEnd = n.startFrame + n.durationFrames;
          if (
            nEnd > fMin &&
            n.startFrame < fMax &&
            n.pitch >= marquee.minPitch &&
            n.pitch <= marquee.maxPitch
          ) {
            selectedNoteIds.add(n.id);
          }
        }
      }
      syncSelectionButtons();
      marquee = null;
      redrawAll();
    } else if (finished.kind === 'move-notes') {
      if (finished.deltaFrames !== 0 || finished.deltaPitch !== 0) {
        store.moveNotes(activeChannel, selectedNoteIds, finished.deltaFrames, finished.deltaPitch);
      } else {
        redrawAll();
      }
    } else if (finished.kind === 'resize-note') {
      if (finished.previewDuration !== finished.originalDuration) {
        store.resizeNotes(activeChannel, buildResizeDurationMap(getSong(), finished));
      } else {
        redrawAll();
      }
    } else if (finished.kind === 'insert-drag') {
      const committedId = store.insertNote(
        activeChannel,
        finished.startFrame,
        finished.previewDuration,
        finished.pitch,
      );
      selectedNoteIds = new Set([committedId]);
      syncSelectionButtons();
      redrawAll();
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    // Ignore shortcuts when typing inside inputs/textareas/selects or while dialogs are open.
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      isAnyModalOpen() ||
      container.hidden
    ) {
      return;
    }

    if (e.key === 'Escape' && !utilitiesMenu.hidden) {
      e.preventDefault();
      setUtilitiesMenuOpen(false);
      return;
    }

    if (e.key === 'Escape' && (drag.kind !== 'none' || marquee !== null)) {
      e.preventDefault();
      stopMarqueeAutoScroll();
      if (drag.kind === 'insert-drag') {
        selectedNoteIds.clear();
        syncSelectionButtons();
      }
      drag = { kind: 'none' };
      marquee = null;
      redrawAll();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      if (e.shiftKey) copySelectedEnvelopes();
      else copySelectedNotes();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      pasteAtPlayhead();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) store.redo();
      else store.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      store.redo();
      return;
    }

    if (e.key === 'Home') {
      e.preventDefault();
      seekPlayheadAndKeepInView(0, 0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      const endFrame = getSongEndFrame(getSong());
      seekPlayheadAndKeepInView(endFrame, endFrame === 0 ? 0 : 0.75);
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dir: -1 | 1 = e.key === 'ArrowRight' ? 1 : -1;
      if (e.ctrlKey || e.metaKey) {
        stepPlayheadByBar(dir);
      } else if (e.shiftKey) {
        seekPlayheadAndKeepInView(playheadFrame + dir * selectedDuration);
      } else {
        seekPlayheadAndKeepInView(playheadFrame + dir);
      }
      return;
    }

    if (e.key === ' ') {
      e.preventDefault();
      togglePlayBtn.click();
      return;
    }
    if (e.key === '1') setActiveTool('insert');
    else if (e.key === '2') setActiveTool('select');
    else if (e.key === '3') setActiveTool('erase');
    else if (e.key === '-' || e.key === '[') {
      selectedDuration = stepDuration(getActiveTempo(), selectedDuration, -1);
      rebuildLengthButtons();
    } else if (e.key === '+' || e.key === '=' || e.key === ']') {
      selectedDuration = stepDuration(getActiveTempo(), selectedDuration, 1);
      rebuildLengthButtons();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNoteIds.size > 0) {
      e.preventDefault();
      store.deleteNotes(activeChannel, selectedNoteIds);
      selectedNoteIds.clear();
      syncSelectionButtons();
    }
  }

  function onTransportUpdate(state: TransportState): void {
    const prevStatus = lastTransportStatus;
    lastTransportStatus = state.status;

    if (
      prevStatus === 'playing' &&
      state.status === 'stopped' &&
      state.lastResult?.stopped &&
      returnOnPauseCheck.checked
    ) {
      returnPlayheadToAnchor();
      return;
    }

    const song = getSong();
    const isPlaying = state.status === 'playing';
    if (isPlaying) {
      pastEndPlayhead = null;
      playheadFrame = toVisualFrame(state.frame, song);
    } else if (pastEndPlayhead !== null) {
      pastEndPlayhead = Math.min(pastEndPlayhead, getMaxPlayheadFrame(song));
      playheadFrame = pastEndPlayhead;
    } else {
      const visual = toVisualFrame(state.frame, song);
      playheadFrame =
        song.loop === null && state.lastResult?.stopped
          ? Math.min(visual, getSongEndFrame(song))
          : visual;
    }
    togglePlayBtn.classList.toggle('is-playing', isPlaying);
    togglePlayBtn.title = isPlaying ? 'Pause (Space)' : 'Play (Space)';
    togglePlayBtn.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
    playheadReadout.textContent = `${playheadFrame}f (${(playheadFrame / NTSC_FRAME_RATE).toFixed(2)}s)`;
    speedSelect.value = String(state.speed);

    if (
      state.status === 'playing' &&
      followCheck.checked &&
      !draggingHScroll &&
      drag.kind !== 'pan' &&
      drag.kind !== 'marquee'
    ) {
      const viewW = rollWrap.clientWidth || 600;
      const px = frameToX(playheadFrame, scrollX, pxPerFrame);
      if (px > viewW * 0.85 || px < 0) {
        scrollX = Math.max(0, playheadFrame * pxPerFrame - viewW * 0.15);
      }
    }

    syncBarSectionInputs();
    rebuildLengthButtons();
    redrawAll();
  }

  const resizeObserver = new ResizeObserver(() => redrawAll());
  resizeObserver.observe(rollWrap);

  function onWindowPointerUp(): void {
    draggingHScroll = false;
    if (draggingRangeSlider) {
      draggingRangeSlider.blur();
      draggingRangeSlider = null;
    }
  }

  function onWindowBlur(): void {
    draggingHScroll = false;
    hoveredRollPitch = null;
    stopMarqueeAutoScroll();
    if (drag.kind !== 'none' || marquee !== null) {
      if (drag.kind === 'insert-drag') {
        selectedNoteIds.clear();
        syncSelectionButtons();
      }
      drag = { kind: 'none' };
      marquee = null;
      redrawAll();
    }
  }

  window.addEventListener('mousedown', onDocumentMouseDown);
  window.addEventListener('mousemove', onWindowMouseMove);
  window.addEventListener('mouseup', onWindowMouseUp);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onKeyDown);

  const unsubStore = store.subscribe(() => {
    syncTransportFromStore();
    syncUiFromStore();
  });

  const unsubTransport = transport.subscribe(onTransportUpdate);

  // Initial sync
  setActiveTool('insert');
  syncTransportFromStore();
  syncUiFromStore();

  return () => {
    stopMarqueeAutoScroll();
    unsubStore();
    unsubTransport();
    resizeObserver.disconnect();
    window.removeEventListener('mousedown', onDocumentMouseDown);
    window.removeEventListener('mousemove', onWindowMouseMove);
    window.removeEventListener('mouseup', onWindowMouseUp);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('keydown', onKeyDown);
    envelopeDialog.dispose();
    auditioner.stop();
  };
}
