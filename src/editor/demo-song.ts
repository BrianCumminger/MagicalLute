import demoSongJson from '../../samples/ff2battle.ff1song.json?raw';
import { deserializeSong, type Song } from '../model/index.ts';

/**
 * Built-in playable 3-channel FF1 demo song (FF2 Battle)
 * used on first visit when no project is saved in localStorage.
 */
export function createDemoSong(): Song {
  return deserializeSong(demoSongJson);
}
