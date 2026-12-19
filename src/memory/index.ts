export {
  MEMORY_SIZE,
  VirtualMemory,
  type AddressRange,
} from './virtual-memory.ts';

export {
  HexParseError,
  formatHexAddress,
  formatHexByte,
  parseHexAddress,
  parseHexBytes,
} from './hex-parser.ts';

export {
  detectTrailingLoopBaseAddress,
  findOutOfBoundsLoopPointers,
  findTrackAddressOverlaps,
  rebaseTrackPointers,
  type OutOfBoundsLoopPointer,
  type TrackRangeOverlap,
} from './relocate.ts';

export {
  CHANNEL_SLOT_SIZE,
  DEFAULT_CHANNEL_BASE,
  DEFAULT_SCORE_BASE_ADDRESS,
  FIXED_CHANNEL_BASE,
  loadHexTracks,
  loadTracksIntoMemory,
  readSongTablePointers,
  type HexTrackInput,
  type LoadedSongMemory,
  type RawTrackData,
  type TrackLoadOptions,
} from './track-loader.ts';

export type { MemoryReader, TrackPointers } from '../types/index.ts';
