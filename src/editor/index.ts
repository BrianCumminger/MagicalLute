export { NoteAuditioner } from './audition.ts';
export { createDemoSong } from './demo-song.ts';
export {
  CHANNEL_MODE_GAIN,
  SongStore,
  computeMovedChannelNotes,
  computeResizedChannelNotes,
  computeResizedNotesMap,
  extractSelectedEnvelopes,
  insertSilenceInSong,
  mergeMonophonicNotes,
  type CopiedEnvelopeEvent,
  type CopiedEnvelopeRange,
  type CopiedEnvelopes,
  type CopiedNote,
  type SongStoreListener,
  type SongStoreOptions,
  type SongStoreSnapshot,
} from './song-store.ts';
