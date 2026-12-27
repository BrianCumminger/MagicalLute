export {
  CHANNEL_PITCH_RANGE,
  PIANO_ROLL_PITCH_RANGE,
  SONG_SCHEMA_VERSION,
  createEmptySong,
  createLoopId,
  createNoteId,
  ff1ToPitch,
  formatPitchName,
  getTempoAtFrame,
  isPitchInRange,
  pitchToFf1,
  type BarChangeEvent,
  type BeatUnit,
  type ChannelMode,
  type EnvelopeEventKind,
  type FiniteLoop,
  type PitchRange,
  type Song,
  type SongLoop,
  type SongNote,
  type SquareChannelId,
  type SquareEnvelopeEvent,
  type SquareTrackModel,
  type TempoEvent,
  type TriangleTrackModel,
} from './song-types.ts';

export {
  clampBarFrames,
  clampBarOffsetFrames,
  clampBarSubdivisions,
  findNearestBarLineFrame,
  getBarLinesInRange,
  getBarSectionAtFrame,
  normalizeBarEvents,
  normalizeBeatUnit,
  snapFrameToBarGrid,
  stepToAdjacentBarLine,
  type BarLineMark,
} from './bar-grid.ts';

export {
  engineFrameToTimelineFrame,
  expandedSpanLength,
  timelineFrameToEngineFrame,
  validateFiniteLoops,
} from './loop-timing.ts';

export {
  canEncodeDuration,
  canEncodeSpan,
  decomposeDuration,
  getSortedTempoDurations,
  getTempoDurations,
  getTempoStepGcd,
  isValidInsertFrame,
  snapToValidDuration,
  stepDuration,
  type DurationOption,
} from './durations.ts';

export {
  SongCompileError,
  compileSong,
  type CompileSongOptions,
  type CompileWarning,
  type CompiledSong,
  type OptimizationStats,
} from './compiler.ts';

export {
  emitOptimizedChannelBytes,
  pruneRedundantEnvelopeEvents,
  pruneRedundantTempoEvents,
  removeRedundantSongData,
  type ChannelSegment,
  type OptimizedTrackResult,
  type PlayableAtom,
  type RedundantDataCleanupStats,
} from './optimizer.ts';

export { decompileTracks, type DecompileOptions } from './decompiler.ts';

export {
  FRAMES_PER_MINUTE,
  classifyBarRelativeDuration,
  evaluateTempoSubdivisions,
  findTempoMatches,
  type NoteValueKind,
  type RelativeDurationLabel,
  type SubdivisionStatus,
  type TempoCandidate,
  type TempoSearchOptions,
  type TempoSubdivisions,
} from './tempo-finder.ts';

export {
  DEFAULT_ROM_STORAGE_KEY,
  FF1_BANK_0D_PRG_OFFSET,
  FF1_INES_HEADER_SIZE,
  FF1_SCORE_DATA_CPU_BASE,
  FF1_SCORE_DATA_MAX_BYTES,
  FF1_SCORE_TABLE_BYTES,
  FF1_SCORE_TABLE_CPU_BASE,
  FF1_SONG_SLOT_COUNT,
  RomPatchError,
  clearBaseRomFromLocalStorage,
  detectFf1RomHeaderSize,
  loadBaseRomFromLocalStorage,
  patchFf1RomWithSong,
  saveBaseRomToLocalStorage,
  type RomPatchResult,
  type StoredBaseRom,
} from './rom-patcher.ts';

export {
  DEFAULT_MP3_BITRATE_KBPS,
  DEFAULT_OGG_VBR_QUALITY,
  DEFAULT_WAV_FADEOUT_SECONDS,
  DEFAULT_WAV_FINITE_TAIL_SECONDS,
  DEFAULT_WAV_LOOP_COUNT,
  DEFAULT_WAV_SAMPLE_RATE,
  WavExportError,
  encodeMonoPcm16Wav,
  estimateMp3Bytes,
  estimateOggBytes,
  estimateWavExportTiming,
  renderSongToMp3,
  renderSongToOgg,
  renderSongToWav,
  type Mp3BitrateKbps,
  type Mp3ExportOptions,
  type Mp3ExportResult,
  type OggExportOptions,
  type OggExportResult,
  type OggVbrQuality,
  type WavExportOptions,
  type WavExportResult,
  type WavTimingEstimate,
} from './wav-exporter.ts';

export {
  DEFAULT_STORAGE_KEY,
  SILENT_LOOP_HEX_AT_ZERO,
  SongParseError,
  clearSongFromLocalStorage,
  deserializeSong,
  loadSongFromLocalStorage,
  saveSongToLocalStorage,
  serializeSong,
  type SerializeSongOptions,
  type SerializedCompiledSong,
  type StorageLike,
} from './persistence.ts';
