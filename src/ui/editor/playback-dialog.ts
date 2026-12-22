import type { NoteAuditioner, SongStore } from '../../editor/index.ts';
import {
  FRAMES_PER_MINUTE,
  findTempoMatches,
  getBarSectionAtFrame,
  getTempoAtFrame,
  normalizeBeatUnit,
  type BeatUnit,
  type SubdivisionStatus,
  type TempoCandidate,
} from '../../model/index.ts';
import {
  validateLoopEventPlacement,
  validateTempoEventPlacement,
} from './event-validation.ts';
import type { EventChipHit } from './piano-roll-renderer.ts';

export interface SelectionBounds {
  readonly startFrame: number;
  readonly endFrame: number;
}

export interface PlaybackDialogController {
  openInsert(
    frame: number,
    defaultAction: 'tempo' | 'loop' | 'bar',
    selection: SelectionBounds | null,
  ): void;
  openEdit(hit: EventChipHit): void;
  isOpen(): boolean;
}

type PlaybackEditTarget =
  | { readonly mode: 'insert' }
  | { readonly mode: 'edit-tempo'; readonly originalFrame: number }
  | { readonly mode: 'edit-bar'; readonly originalFrame: number }
  | { readonly mode: 'edit-infinite-loop' }
  | { readonly mode: 'edit-finite-loop'; readonly loopId: string };

const SUB_BADGES: readonly {
  readonly key: keyof TempoCandidate['subdivisions'];
  readonly label: string;
  readonly fullName: string;
}[] = [
  { key: 'half', label: '1/2', fullName: 'Half note' },
  { key: 'quarter', label: '1/4', fullName: 'Quarter note' },
  { key: 'eighth', label: '1/8', fullName: '8th note' },
  { key: 'sixteenth', label: '1/16', fullName: '16th note' },
  { key: 'thirtysecond', label: '1/32', fullName: '32nd note' },
  { key: 'dotted', label: 'Dot', fullName: 'Dotted notes' },
  { key: 'triplets', label: 'Trip', fullName: 'Triplets' },
];

/**
 * Self-contained controller for the Playback Event Dialog:
 * - Tempo Change: BPM best-fit calculator with Tap Tempo, error%, subdivision coverage badges,
 *   4-beat NES metronome preview, and optional auto-sync of `barFrames`.
 * - Loop: Infinite ($D0) or Finite ($D1-$D7) loop bounds and repeat count.
 */
export function createPlaybackDialogController(
  dialog: HTMLDialogElement,
  store: SongStore,
  auditioner: NoteAuditioner,
  onStopPlaybackForPreview: () => void,
): PlaybackDialogController {
  const form = dialog.querySelector<HTMLFormElement>('[data-playback-form]')!;
  const titleEl = dialog.querySelector<HTMLElement>('[data-pb-dialog-title]')!;
  const frameWrap = dialog.querySelector<HTMLElement>('[data-pb-frame-wrap]')!;
  const frameInput = dialog.querySelector<HTMLInputElement>('[data-pb-frame]')!;
  const actionWrap = dialog.querySelector<HTMLElement>('[data-pb-action-wrap]')!;
  const actionSelect = dialog.querySelector<HTMLSelectElement>('[data-pb-action]')!;

  // Tempo calculator elements
  const tempoSection = dialog.querySelector<HTMLElement>('[data-pb-tempo-section]')!;
  const bpmInput = dialog.querySelector<HTMLInputElement>('[data-pb-bpm]')!;
  const tapBtn = dialog.querySelector<HTMLButtonElement>('[data-pb-tap]')!;
  const beatsPerBarInput = dialog.querySelector<HTMLInputElement>('[data-pb-beats-per-bar]')!;
  const beatUnitSelect = dialog.querySelector<HTMLSelectElement>('[data-pb-beat-unit]')!;
  const reqEighth = dialog.querySelector<HTMLInputElement>('[data-pb-req="eighth"]')!;
  const reqSixteenth = dialog.querySelector<HTMLInputElement>('[data-pb-req="sixteenth"]')!;
  const reqThirtysecond = dialog.querySelector<HTMLInputElement>('[data-pb-req="thirtysecond"]')!;
  const reqDotted = dialog.querySelector<HTMLInputElement>('[data-pb-req="dotted"]')!;
  const reqTriplets = dialog.querySelector<HTMLInputElement>('[data-pb-req="triplets"]')!;
  const matchListEl = dialog.querySelector<HTMLElement>('[data-pb-match-list]')!;
  const quickTableBtns = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('[data-pb-table-btn]'),
  );
  const selectedSummaryEl = dialog.querySelector<HTMLElement>('[data-pb-tempo-summary]')!;
  const syncBarCheck = dialog.querySelector<HTMLInputElement>('[data-pb-sync-bar]')!;
  const syncBarLabel = dialog.querySelector<HTMLElement>('[data-pb-sync-bar-label]')!;

  // Loop elements
  const loopSection = dialog.querySelector<HTMLElement>('[data-pb-loop-section]')!;
  const loopStartInput = dialog.querySelector<HTMLInputElement>('[data-pb-loop-start]')!;
  const loopEndInput = dialog.querySelector<HTMLInputElement>('[data-pb-loop-end]')!;
  const loopCountSelect = dialog.querySelector<HTMLSelectElement>('[data-pb-loop-count]')!;

  // Bar lines change elements
  const barSection = dialog.querySelector<HTMLElement>('[data-pb-bar-section]')!;
  const barLengthInput = dialog.querySelector<HTMLInputElement>('[data-pb-bar-length]')!;
  const barOffsetInput = dialog.querySelector<HTMLInputElement>('[data-pb-bar-offset]')!;
  const barSubdivisionsInput = dialog.querySelector<HTMLInputElement>('[data-pb-bar-subdivisions]')!;
  const barBeatUnitSelect = dialog.querySelector<HTMLSelectElement>('[data-pb-bar-beat-unit]')!;

  const errorEl = dialog.querySelector<HTMLElement>('[data-pb-error]')!;
  const deleteBtn = dialog.querySelector<HTMLButtonElement>('[data-pb-delete]')!;
  const cancelBtn = dialog.querySelector<HTMLButtonElement>('[data-pb-cancel]')!;

  let editTarget: PlaybackEditTarget = { mode: 'insert' };
  let selectedTempoIndex = 5;
  let selectedBeatFrames = 16;
  const tapTimestamps: number[] = [];

  function getBeatsPerBar(): number {
    const parsed = Number.parseInt(beatsPerBarInput.value, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 4;
  }

  function getBeatUnit(): BeatUnit {
    return normalizeBeatUnit(Number.parseInt(beatUnitSelect.value, 10));
  }

  function validateCurrentEvent(): void {
    frameInput.classList.remove('is-invalid');
    loopStartInput.classList.remove('is-invalid');
    loopEndInput.classList.remove('is-invalid');
    errorEl.hidden = true;

    const song = store.getSnapshot().song;
    const action = actionSelect.value;

    if (action === 'tempo') {
      const raw = frameInput.value.trim();
      if (!/^\d+$/.test(raw)) {
        frameInput.classList.add('is-invalid');
        errorEl.textContent = 'Frame must be a non-negative integer.';
        errorEl.hidden = false;
        return;
      }
      const frame = Number.parseInt(raw, 10);
      const origFrame = editTarget.mode === 'edit-tempo' ? editTarget.originalFrame : null;
      const err = validateTempoEventPlacement(song, frame, selectedTempoIndex, origFrame);
      if (err) {
        frameInput.classList.add('is-invalid');
        errorEl.textContent = `Warning: ${err}`;
        errorEl.hidden = false;
      }
      return;
    }

    if (action === 'loop') {
      const rawStart = loopStartInput.value.trim();
      const rawEnd = loopEndInput.value.trim();
      if (!/^\d+$/.test(rawStart)) {
        loopStartInput.classList.add('is-invalid');
        errorEl.textContent = 'Start Frame must be a non-negative integer.';
        errorEl.hidden = false;
        return;
      }
      if (!/^\d+$/.test(rawEnd)) {
        loopEndInput.classList.add('is-invalid');
        errorEl.textContent = 'End Frame must be a positive integer.';
        errorEl.hidden = false;
        return;
      }
      const startFrame = Number.parseInt(rawStart, 10);
      const endFrame = Number.parseInt(rawEnd, 10);
      if (endFrame <= startFrame) {
        loopEndInput.classList.add('is-invalid');
        errorEl.textContent = 'End Frame must be greater than Start Frame.';
        errorEl.hidden = false;
        return;
      }

      const repeatCount = Math.max(0, Math.min(7, Number.parseInt(loopCountSelect.value, 10) || 0));
      const res = validateLoopEventPlacement(
        song,
        startFrame,
        endFrame,
        repeatCount,
        editTarget.mode === 'edit-infinite-loop',
        editTarget.mode === 'edit-finite-loop' ? editTarget.loopId : null,
      );

      if (res.boundsError) {
        loopStartInput.classList.add('is-invalid');
        loopEndInput.classList.add('is-invalid');
        errorEl.textContent = res.boundsError;
        errorEl.hidden = false;
        return;
      }

      const msgs: string[] = [];
      if (res.startError) {
        loopStartInput.classList.add('is-invalid');
        msgs.push(`Warning (Start): ${res.startError}`);
      }
      if (res.endError) {
        loopEndInput.classList.add('is-invalid');
        msgs.push(`Warning (End): ${res.endError}`);
      }
      if (msgs.length > 0) {
        errorEl.textContent = msgs.join('\n');
        errorEl.hidden = false;
      }
      return;
    }

    // Bar Lines Change: visual-only, validate frame >= 0
    const raw = frameInput.value.trim();
    if (!/^\d+$/.test(raw)) {
      frameInput.classList.add('is-invalid');
      errorEl.textContent = 'Frame must be a non-negative integer.';
      errorEl.hidden = false;
    }
  }

  function syncVisibility(): void {
    const action = actionSelect.value;
    const isTempo = action === 'tempo';
    const isLoop = action === 'loop';
    const isBar = action === 'bar';
    tempoSection.hidden = !isTempo;
    loopSection.hidden = !isLoop;
    barSection.hidden = !isBar;
    frameWrap.hidden = isLoop;
    dialog.classList.toggle('daw-dialog-tempo', isTempo);
    validateCurrentEvent();
  }

  function updateSummaryAndTableStrip(): void {
    const hex = `$${(0xf9 + selectedTempoIndex).toString(16).toUpperCase()}`;
    const bpm = FRAMES_PER_MINUTE / Math.max(1, selectedBeatFrames);
    const beatsPerBar = getBeatsPerBar();
    const beatUnit = getBeatUnit();
    const barFrames = selectedBeatFrames * beatsPerBar;

    selectedSummaryEl.textContent = `Selected: Tempo ${selectedTempoIndex} (${hex}) — Beat ${selectedBeatFrames}f (${bpm.toFixed(1)} BPM)`;
    syncBarLabel.textContent = `Also set Bar Lines to ${barFrames}f (${beatsPerBar}/${beatUnit}, ${beatsPerBar} × ${selectedBeatFrames}f)`;

    for (const btn of quickTableBtns) {
      btn.classList.toggle('is-active', Number(btn.dataset.pbTableBtn) === selectedTempoIndex);
    }
  }

  function renderMatches(): void {
    const rawBpm = bpmInput.value.trim();
    const targetBpm = rawBpm.length > 0 ? Number.parseFloat(rawBpm) : null;
    const beatsPerBar = getBeatsPerBar();

    const matches = findTempoMatches({
      targetBpm: targetBpm !== null && Number.isFinite(targetBpm) && targetBpm > 0 ? targetBpm : null,
      beatsPerBar,
      requireEighth: reqEighth.checked,
      requireSixteenth: reqSixteenth.checked,
      requireThirtysecond: reqThirtysecond.checked,
      requireDotted: reqDotted.checked,
      requireTriplets: reqTriplets.checked,
    });

    matchListEl.replaceChildren();

    if (matches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tempo-empty';
      empty.textContent = 'No FF1 tempo table matches all selected filters.';
      matchListEl.appendChild(empty);
      updateSummaryAndTableStrip();
      return;
    }

    const visible = matches.slice(0, 18);
    for (const m of visible) {
      const row = document.createElement('div');
      const isSelected =
        m.tempoIndex === selectedTempoIndex && m.beatFrames === selectedBeatFrames;
      row.className = `tempo-row${isSelected ? ' is-active' : ''}`;

      const selectPart = document.createElement('button');
      selectPart.type = 'button';
      selectPart.className = 'btn btn-ghost tempo-row-main';

      const tableBadge = document.createElement('span');
      tableBadge.className = 'tempo-code';
      tableBadge.textContent = `T${m.tempoIndex} (${m.hexOpcode})`;

      const bpmInfo = document.createElement('span');
      bpmInfo.className = 'tempo-bpm';
      bpmInfo.textContent = `${m.actualBpm.toFixed(1)} BPM`;

      const beatInfo = document.createElement('span');
      beatInfo.className = 'tempo-beat';
      beatInfo.textContent = `Beat ${m.beatFrames}f`;

      selectPart.append(tableBadge, bpmInfo, beatInfo);

      if (targetBpm !== null && Number.isFinite(targetBpm) && targetBpm > 0) {
        const errSpan = document.createElement('span');
        const absErr = Math.abs(m.errorPercent);
        const errClass = absErr <= 1.5 ? 'is-good' : absErr <= 4.0 ? 'is-warn' : 'is-far';
        errSpan.className = `tempo-err ${errClass}`;
        const sign = m.errorPercent >= 0 ? '+' : '';
        errSpan.textContent = `${sign}${m.errorPercent.toFixed(1)}%`;
        selectPart.appendChild(errSpan);
      }

      const subGroup = document.createElement('span');
      subGroup.className = 'tempo-subs';
      for (const s of SUB_BADGES) {
        const status: SubdivisionStatus = m.subdivisions[s.key];
        const pill = document.createElement('span');
        pill.className = `sub-pill sub-${status}`;
        pill.textContent = status === 'approx' ? `~${s.label}` : s.label;
        pill.title = `${s.fullName}: ${
          status === 'exact'
            ? 'exact in table'
            : status === 'approx'
              ? 'approximate (±1f)'
              : 'not in table'
        }`;
        subGroup.appendChild(pill);
      }
      selectPart.appendChild(subGroup);

      selectPart.addEventListener('click', () => {
        selectedTempoIndex = m.tempoIndex;
        selectedBeatFrames = m.beatFrames;
        renderMatches();
        updateSummaryAndTableStrip();
        validateCurrentEvent();
      });

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'btn btn-xs tempo-preview-btn';
      previewBtn.textContent = '\u25b6';
      previewBtn.title = `Preview ${m.actualBpm.toFixed(1)} BPM metronome (${m.beatFrames}f beat)`;
      previewBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectedTempoIndex = m.tempoIndex;
        selectedBeatFrames = m.beatFrames;
        renderMatches();
        updateSummaryAndTableStrip();
        validateCurrentEvent();
        onStopPlaybackForPreview();
        void auditioner.playMetronomePreview(m.beatFrames, Math.max(1, Math.min(8, beatsPerBar)));
      });

      row.append(selectPart, previewBtn);
      matchListEl.appendChild(row);
    }

    updateSummaryAndTableStrip();
  }

  // Event listeners
  frameInput.addEventListener('input', validateCurrentEvent);
  frameInput.addEventListener('change', validateCurrentEvent);
  loopStartInput.addEventListener('input', validateCurrentEvent);
  loopStartInput.addEventListener('change', validateCurrentEvent);
  loopEndInput.addEventListener('input', validateCurrentEvent);
  loopEndInput.addEventListener('change', validateCurrentEvent);
  loopCountSelect.addEventListener('change', validateCurrentEvent);

  actionSelect.addEventListener('change', () => {
    syncVisibility();
    if (actionSelect.value === 'tempo') {
      renderMatches();
    }
  });

  bpmInput.addEventListener('input', () => {
    const raw = bpmInput.value.trim();
    const parsed = Number.parseFloat(raw);
    if (raw.length > 0 && Number.isFinite(parsed) && parsed > 0) {
      const top = findTempoMatches({
        targetBpm: parsed,
        beatsPerBar: getBeatsPerBar(),
        requireEighth: reqEighth.checked,
        requireSixteenth: reqSixteenth.checked,
        requireThirtysecond: reqThirtysecond.checked,
        requireDotted: reqDotted.checked,
        requireTriplets: reqTriplets.checked,
      })[0];
      if (top) {
        selectedTempoIndex = top.tempoIndex;
        selectedBeatFrames = top.beatFrames;
      }
    }
    renderMatches();
    validateCurrentEvent();
  });

  tapBtn.addEventListener('click', () => {
    const now = performance.now();
    // Reset tap history if more than 2.2 seconds elapsed since previous tap
    if (tapTimestamps.length > 0 && now - tapTimestamps[tapTimestamps.length - 1] > 2200) {
      tapTimestamps.length = 0;
    }
    tapTimestamps.push(now);
    if (tapTimestamps.length > 5) {
      tapTimestamps.shift();
    }
    if (tapTimestamps.length >= 2) {
      const spanMs = tapTimestamps[tapTimestamps.length - 1] - tapTimestamps[0];
      const avgBeatMs = spanMs / (tapTimestamps.length - 1);
      const bpm = Math.round(60_000 / avgBeatMs);
      if (bpm >= 45 && bpm <= 260) {
        bpmInput.value = String(bpm);
        bpmInput.dispatchEvent(new Event('input'));
      }
    }
  });

  beatsPerBarInput.addEventListener('input', () => renderMatches());
  beatUnitSelect.addEventListener('change', () => updateSummaryAndTableStrip());

  for (const el of [reqEighth, reqSixteenth, reqThirtysecond, reqDotted, reqTriplets]) {
    el.addEventListener('change', () => renderMatches());
  }

  for (const btn of quickTableBtns) {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.pbTableBtn);
      selectedTempoIndex = idx;
      // Pick the best beatFrames in that table for current targetBpm (or canonical best)
      const rawBpm = bpmInput.value.trim();
      const targetBpm = rawBpm.length > 0 ? Number.parseFloat(rawBpm) : null;
      const inTable = findTempoMatches({
        targetBpm: targetBpm && Number.isFinite(targetBpm) ? targetBpm : null,
        beatsPerBar: getBeatsPerBar(),
      }).filter((m) => m.tempoIndex === idx);
      if (inTable[0]) {
        selectedBeatFrames = inTable[0].beatFrames;
      }
      renderMatches();
      validateCurrentEvent();
    });
  }

  cancelBtn.addEventListener('click', () => {
    auditioner.stop();
    dialog.close();
  });

  dialog.addEventListener('close', () => {
    auditioner.stop();
  });

  deleteBtn.addEventListener('click', () => {
    if (editTarget.mode === 'edit-tempo' && editTarget.originalFrame > 0) {
      store.removeTempoEvent(editTarget.originalFrame);
    } else if (editTarget.mode === 'edit-bar' && editTarget.originalFrame > 0) {
      store.removeBarEvent(editTarget.originalFrame);
    } else if (editTarget.mode === 'edit-infinite-loop') {
      store.setLoop(null);
    } else if (editTarget.mode === 'edit-finite-loop') {
      store.removeFiniteLoop(editTarget.loopId);
    }
    dialog.close();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    errorEl.hidden = true;

    if (actionSelect.value === 'tempo') {
      const frame = Math.max(0, Number.parseInt(frameInput.value, 10) || 0);
      store.batch(() => {
        if (
          editTarget.mode === 'edit-tempo' &&
          editTarget.originalFrame > 0 &&
          editTarget.originalFrame !== frame
        ) {
          store.removeTempoEvent(editTarget.originalFrame);
        }
        store.setTempoEvent(frame, selectedTempoIndex);
        if (syncBarCheck.checked) {
          const beatsPerBar = getBeatsPerBar();
          const beatUnit = getBeatUnit();
          const existingBar = store.getSnapshot().song.barEvents.find((ev) => ev.frame === frame);
          const offsetFrames = existingBar ? existingBar.offsetFrames : 0;
          store.setBarEvent(frame, selectedBeatFrames * beatsPerBar, offsetFrames, beatsPerBar, beatUnit);
        }
      });
      dialog.close();
      return;
    }

    if (actionSelect.value === 'bar') {
      const frame = Math.max(0, Number.parseInt(frameInput.value, 10) || 0);
      const barLength = Number.parseInt(barLengthInput.value, 10);
      const barOffset = Number.parseInt(barOffsetInput.value, 10);
      const barSubdivisions = Number.parseInt(barSubdivisionsInput.value, 10);
      const barBeatUnit = normalizeBeatUnit(Number.parseInt(barBeatUnitSelect.value, 10));
      store.batch(() => {
        if (
          editTarget.mode === 'edit-bar' &&
          editTarget.originalFrame > 0 &&
          editTarget.originalFrame !== frame
        ) {
          store.removeBarEvent(editTarget.originalFrame);
        }
        store.setBarEvent(
          frame,
          Number.isFinite(barLength) ? barLength : 64,
          Number.isFinite(barOffset) ? barOffset : 0,
          Number.isFinite(barSubdivisions) ? barSubdivisions : 4,
          barBeatUnit,
        );
      });
      dialog.close();
      return;
    }

    // Loop (infinite $D0 when count === 0, finite $D1-$D7 when count in 1..7)
    const song = store.getSnapshot().song;
    const startFrame = Math.max(0, Number.parseInt(loopStartInput.value, 10) || 0);
    const activeBar = getBarSectionAtFrame(song.barEvents, startFrame);
    const endFrame = Math.max(
      startFrame + 1,
      Number.parseInt(loopEndInput.value, 10) || startFrame + activeBar.barFrames,
    );
    const repeatCount = Math.max(0, Math.min(7, Number.parseInt(loopCountSelect.value, 10) || 0));

    let err: string | null = null;
    try {
      store.batch(() => {
        if (repeatCount === 0) {
          if (editTarget.mode === 'edit-finite-loop') {
            store.removeFiniteLoop(editTarget.loopId);
          }
          const e2 = store.setLoop({ startFrame, endFrame });
          if (e2) throw new Error(e2);
        } else {
          if (editTarget.mode === 'edit-infinite-loop') {
            store.setLoop(null);
          }
          const e2 = store.upsertFiniteLoop({
            id: editTarget.mode === 'edit-finite-loop' ? editTarget.loopId : undefined,
            startFrame,
            endFrame,
            repeatCount,
          });
          if (e2) throw new Error(e2);
        }
      });
    } catch (caught) {
      err = caught instanceof Error ? caught.message : String(caught);
    }

    if (err) {
      errorEl.textContent = err;
      errorEl.hidden = false;
      return;
    }
    dialog.close();
  });

  function initTempoPickerState(tempoIndex: number, frame: number): void {
    const song = store.getSnapshot().song;
    const activeBar = getBarSectionAtFrame(song.barEvents, frame);
    selectedTempoIndex = tempoIndex;
    beatsPerBarInput.value = String(activeBar.subdivisions);
    beatUnitSelect.value = String(activeBar.beatUnit);
    const beatsPerBar = getBeatsPerBar();
    const impliedBeat = Math.round(activeBar.barFrames / beatsPerBar);
    const tableMatches = findTempoMatches({ targetBpm: null, beatsPerBar }).filter(
      (m) => m.tempoIndex === tempoIndex,
    );
    const exactMatch = tableMatches.find((m) => m.beatFrames === impliedBeat);
    selectedBeatFrames = exactMatch ? exactMatch.beatFrames : (tableMatches[0]?.beatFrames ?? 16);

    bpmInput.value = String(Math.round(FRAMES_PER_MINUTE / selectedBeatFrames));
    syncBarCheck.checked = frame === 0;
    tapTimestamps.length = 0;
    renderMatches();
  }

  return {
    openInsert(
      frame: number,
      defaultAction: 'tempo' | 'loop' | 'bar',
      selection: SelectionBounds | null,
    ): void {
      const song = store.getSnapshot().song;
      const activeBar = getBarSectionAtFrame(song.barEvents, frame);
      editTarget = { mode: 'insert' };
      titleEl.textContent = 'Insert Playback Event';
      actionWrap.hidden = false;
      actionSelect.value = defaultAction;

      frameInput.value = String(frame);
      frameInput.disabled = false;

      const currentTempo = getTempoAtFrame(song.tempoEvents, frame);
      initTempoPickerState(currentTempo, frame);

      barLengthInput.value = String(activeBar.barFrames);
      barOffsetInput.value = '0';
      barSubdivisionsInput.value = String(activeBar.subdivisions);
      barBeatUnitSelect.value = String(activeBar.beatUnit);

      loopStartInput.value = String(selection ? selection.startFrame : frame);
      loopEndInput.value = String(selection ? selection.endFrame : frame + activeBar.barFrames);
      loopCountSelect.value = song.loop === null ? '0' : '1';

      deleteBtn.hidden = true;
      syncVisibility();
      dialog.showModal();
    },

    openEdit(hit: EventChipHit): void {
      const song = store.getSnapshot().song;
      actionWrap.hidden = true;
      errorEl.hidden = true;

      if (hit.kind === 'tempo') {
        editTarget = { mode: 'edit-tempo', originalFrame: hit.frame };
        titleEl.textContent = 'Edit Tempo Change';
        actionSelect.value = 'tempo';
        frameInput.value = String(hit.frame);
        frameInput.disabled = hit.frame === 0;
        initTempoPickerState(hit.value, hit.frame);
        deleteBtn.hidden = hit.frame === 0;
      } else if (hit.kind === 'bar') {
        const ev = song.barEvents.find((e) => e.frame === hit.frame);
        if (!ev) return;
        editTarget = { mode: 'edit-bar', originalFrame: ev.frame };
        titleEl.textContent = 'Edit Bar Lines Change';
        actionSelect.value = 'bar';
        frameInput.value = String(ev.frame);
        frameInput.disabled = ev.frame === 0;
        barLengthInput.value = String(ev.barFrames);
        barOffsetInput.value = String(ev.offsetFrames);
        barSubdivisionsInput.value = String(ev.subdivisions);
        barBeatUnitSelect.value = String(ev.beatUnit);
        deleteBtn.hidden = ev.frame === 0;
      } else if (hit.kind === 'loop-infinite' && song.loop) {
        editTarget = { mode: 'edit-infinite-loop' };
        titleEl.textContent = 'Edit Infinite Loop ($D0)';
        actionSelect.value = 'loop';
        loopStartInput.value = String(song.loop.startFrame);
        loopEndInput.value = String(song.loop.endFrame);
        loopCountSelect.value = '0';
        deleteBtn.hidden = false;
      } else if (hit.kind === 'loop-finite' && hit.loopId) {
        const fl = song.finiteLoops.find((l) => l.id === hit.loopId);
        if (!fl) return;
        editTarget = { mode: 'edit-finite-loop', loopId: fl.id };
        titleEl.textContent = `Edit Finite Loop ($D${fl.repeatCount})`;
        actionSelect.value = 'loop';
        loopStartInput.value = String(fl.startFrame);
        loopEndInput.value = String(fl.endFrame);
        loopCountSelect.value = String(fl.repeatCount);
        deleteBtn.hidden = false;
      }

      syncVisibility();
      dialog.showModal();
    },

    isOpen(): boolean {
      return dialog.open;
    },
  };
}
