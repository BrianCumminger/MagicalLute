import { CHANNELS, type ChannelId, type MemoryReader, type TrackPointers } from '../types/index.ts';
import { formatHexAddress, parseHexAddress, parseHexBytes } from './hex-parser.ts';
import { rebaseTrackPointers } from './relocate.ts';
import { VirtualMemory, type AddressRange } from './virtual-memory.ts';

export const DEFAULT_SCORE_BASE_ADDRESS = 0x8000;

/** Default per-channel base addresses used in Import/Export Hex UI and compilation. */
export const DEFAULT_CHANNEL_BASE: Readonly<TrackPointers> = {
  sq1: 0x8100,
  sq2: 0x8600,
  tri: 0x8b00,
};

/** Fixed non-overlapping 4 KB memory slots assigned to each channel during internal playback. */
export const FIXED_CHANNEL_BASE: Readonly<TrackPointers> = {
  sq1: 0x8000,
  sq2: 0x9000,
  tri: 0xa000,
};

export const CHANNEL_SLOT_SIZE = 0x1000;

export interface RawTrackData {
  readonly sq1: Uint8Array;
  readonly sq2: Uint8Array;
  readonly tri: Uint8Array;
}

export interface TrackLoadOptions {
  /** Source base address each channel's loop pointers were authored against (defaults to each channel's fixed slot). */
  readonly sourceBases?: Partial<TrackPointers>;
}

export interface LoadedSongMemory {
  readonly memory: VirtualMemory;
  /** Always the fixed playback addresses ($8000, $9000, $A000). */
  readonly pointers: TrackPointers;
  /** The original base addresses supplied for each channel before rebasing. */
  readonly sourceBases: TrackPointers;
  readonly active: Readonly<Record<ChannelId, boolean>>;
  readonly layout: Readonly<Record<ChannelId, AddressRange>>;
}

export interface HexTrackInput {
  readonly sq1Hex: string;
  readonly sq2Hex: string;
  readonly triHex: string;
  readonly sq1BaseHex: string;
  readonly sq2BaseHex: string;
  readonly triBaseHex: string;
}

/**
 * Rebases all 3 FF1 tracks from their source base addresses into fixed,
 * non-overlapping slots ($8000 for sq1, $9000 for sq2, $A000 for tri)
 * inside a single VirtualMemory instance.
 */
export function loadTracksIntoMemory(
  tracks: RawTrackData,
  options: TrackLoadOptions = {},
): LoadedSongMemory {
  const memory = new VirtualMemory();
  const sourceBases: TrackPointers = {
    sq1: options.sourceBases?.sq1 ?? FIXED_CHANNEL_BASE.sq1,
    sq2: options.sourceBases?.sq2 ?? FIXED_CHANNEL_BASE.sq2,
    tri: options.sourceBases?.tri ?? FIXED_CHANNEL_BASE.tri,
  };

  const layout = {} as Record<ChannelId, AddressRange>;

  for (const ch of CHANNELS) {
    const raw = tracks[ch];
    if (raw.length > CHANNEL_SLOT_SIZE) {
      throw new RangeError(
        `Channel ${ch.toUpperCase()} track (${raw.length} bytes) exceeds ${CHANNEL_SLOT_SIZE}-byte slot at $${formatHexAddress(FIXED_CHANNEL_BASE[ch])}.`,
      );
    }

    const rebased = rebaseTrackPointers(raw, sourceBases[ch], FIXED_CHANNEL_BASE[ch]);
    layout[ch] = memory.writeBytes(FIXED_CHANNEL_BASE[ch], rebased);
  }

  return {
    memory,
    pointers: { ...FIXED_CHANNEL_BASE },
    sourceBases,
    active: {
      sq1: tracks.sq1.length > 0,
      sq2: tracks.sq2.length > 0,
      tri: tracks.tri.length > 0,
    },
    layout,
  };
}

/**
 * Parses 3 track hex strings and their per-channel source base addresses,
 * rebasing loop pointers into the fixed $8000 / $9000 / $A000 memory slots.
 */
export function loadHexTracks(input: HexTrackInput): LoadedSongMemory {
  const sq1 = parseHexBytes(input.sq1Hex);
  const sq2 = parseHexBytes(input.sq2Hex);
  const tri = parseHexBytes(input.triHex);

  const sourceBases: TrackPointers = {
    sq1: parseHexAddress(input.sq1BaseHex),
    sq2: parseHexAddress(input.sq2BaseHex),
    tri: parseHexAddress(input.triBaseHex),
  };

  return loadTracksIntoMemory({ sq1, sq2, tri }, { sourceBases });
}

/**
 * Reads a song's 3 channel pointers from an FF1 bank $0D score pointer table
 * (8 bytes per song: sq1 word, sq2 word, tri word, 2 bytes padding).
 *
 * `songIndex` is 0-based (matching FF1's `(music_track - 1) * 8` in bank_0D.asm).
 */
export function readSongTablePointers(
  memory: MemoryReader,
  songIndex: number,
  tableBase: number = DEFAULT_SCORE_BASE_ADDRESS,
): TrackPointers {
  if (!Number.isInteger(songIndex) || songIndex < 0) {
    throw new RangeError(`songIndex must be a non-negative integer, got ${songIndex}.`);
  }

  const entryAddr = (tableBase + songIndex * 8) & 0xffff;
  return {
    sq1: memory.readWord(entryAddr),
    sq2: memory.readWord(entryAddr + 2),
    tri: memory.readWord(entryAddr + 4),
  };
}
