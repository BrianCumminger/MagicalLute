import { describe, expect, it } from 'vitest';
import { createEmptySong, type Song } from '../../model/index.ts';
import {
  validateEnvelopeFramePlacement,
  validateLoopEventPlacement,
  validateTempoEventPlacement,
} from './event-validation.ts';

describe('event-validation live dialog checks', () => {
  it('clears envelope warning immediately when typing a valid frame even if another channel or sibling chip has an error', () => {
    const base = createEmptySong('Env Validate');
    const song: Song = {
      ...base,
      tempoEvents: [{ frame: 0, tempoIndex: 2 }], // Tempo 2 ($FB): min duration 3f (1f, 2f, 5f unencodable)
      tracks: {
        sq1: {
          notes: [{ id: 's1', startFrame: 9, durationFrames: 8, pitch: 67 }],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
            // Pre-existing sibling pattern+speed pair at invalid frame 10
            { frame: 10, kind: 'pattern', value: 2 },
            { frame: 10, kind: 'speed', value: 4 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: {
          // Pre-existing unrelated unencodable 1f gap on Tri (0..1)
          notes: [{ id: 't1', startFrame: 1, durationFrames: 24, pitch: 43 }],
        },
      },
    };

    // Frame 10 splits Sq1 note [9..17) into 1f + 7f -> warns
    expect(validateEnvelopeFramePlacement(song, 'sq1', 10, 10)).toMatch(/Duration of 1 frame/);
    // Changing to valid frame 9 or 13 or 17 clears the warning immediately (ignores sibling at 10 & Tri error!)
    expect(validateEnvelopeFramePlacement(song, 'sq1', 9, 10)).toBeNull();
    expect(validateEnvelopeFramePlacement(song, 'sq1', 13, 10)).toBeNull();
    expect(validateEnvelopeFramePlacement(song, 'sq1', 17, 10)).toBeNull();
  });

  it('validates tempo event start frame and loop start/end independently', () => {
    const base = createEmptySong('Playback Validate');
    const song: Song = {
      ...base,
      tempoEvents: [{ frame: 0, tempoIndex: 2 }], // $FB
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 's1', startFrame: 0, durationFrames: 24, pitch: 60 },
            { id: 's2', startFrame: 24, durationFrames: 24, pitch: 64 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    // Tempo change at frame 1 splits 0..24 into 1f -> warns; moving to 24 clears immediately
    expect(validateTempoEventPlacement(song, 1, 5, null)).toMatch(/Duration of 1 frame/);
    expect(validateTempoEventPlacement(song, 24, 5, null)).toBeNull();

    // Loop with bad start (1) and bad end (25): fixing start to 0 clears startError while keeping endError
    const bothBad = validateLoopEventPlacement(song, 1, 25, 0, false, null);
    expect(bothBad.startError).toMatch(/Duration of 1 frame/);
    expect(bothBad.endError).toMatch(/Duration of 1 frame/);

    const startFixed = validateLoopEventPlacement(song, 0, 25, 0, false, null);
    expect(startFixed.startError).toBeNull();
    expect(startFixed.endError).toMatch(/Duration of 1 frame/);

    const bothFixed = validateLoopEventPlacement(song, 0, 48, 0, false, null);
    expect(bothFixed.boundsError).toBeNull();
    expect(bothFixed.startError).toBeNull();
    expect(bothFixed.endError).toBeNull();
  });
});
