import { loadHexTracks } from '../memory/index.ts';
import { decompileTracks, type Song } from '../model/index.ts';

/**
 * Built-in playable 3-channel FF1 demo song (Prelude-inspired arpeggio + melody + bassline)
 * used on first visit when no project is saved in localStorage.
 */
export function createDemoSong(): Song {
  const loaded = loadHexTracks({
    sq1BaseHex: '8000',
    sq2BaseHex: '9000',
    triBaseHex: 'A000',
    sq1Hex:
      'FE E0 F8 05 D9 07 27 47 77 DA 07 27 47 77 D1 04 80 ' +
      'D8 97 B7 D9 07 47 97 B7 DA 07 47 D1 11 80 D0 04 80',
    sq2Hex: 'FE E8 F8 0A DA 43 75 45 23 03 43 25 05 D9 B3 93 D0 04 90',
    triHex: 'FE D9 04 C7 04 C7 D1 01 A0 D8 94 C7 94 C7 D1 09 A0 D0 01 A0',
  });

  return decompileTracks(loaded.memory, loaded.pointers, loaded.active, {
    title: 'Prelude Demo',
    barFrames: 64,
    beatDivisions: 4,
  });
}
