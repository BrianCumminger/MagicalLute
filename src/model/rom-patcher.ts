import type { TrackPointers } from '../types/index.ts';
import { compileSong, type OptimizationStats } from './compiler.ts';
import type { StorageLike } from './persistence.ts';
import type { Song } from './song-types.ts';

/** Bank 0D starts at PRG offset 0x34000 (bank 13 * 16 KB). With a 16-byte iNES header: 0x34010. */
export const FF1_BANK_0D_PRG_OFFSET = 0x34000;
export const FF1_INES_HEADER_SIZE = 0x10;
export const FF1_SCORE_TABLE_CPU_BASE = 0x8000;
export const FF1_SCORE_TABLE_BYTES = 0x100; // 32 song slots * 8 bytes each
export const FF1_SONG_SLOT_COUNT = 32;
export const FF1_SCORE_DATA_CPU_BASE = 0x8100;
/** MiniGame_ShufflePuzzle begins at $9DA0 (0x35DB0 with header), leaving 0x1CA0 = 7,328 bytes. */
export const FF1_SCORE_DATA_MAX_BYTES = 0x9da0 - FF1_SCORE_DATA_CPU_BASE; // 7,328 bytes

export const DEFAULT_ROM_STORAGE_KEY = 'ff1-music-editor:ff1-base-rom';

export class RomPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RomPatchError';
  }
}

export interface StoredBaseRom {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly headerSize: number;
}

export interface RomPatchResult {
  readonly patchedRom: Uint8Array;
  readonly headerSize: number;
  readonly pointers: TrackPointers;
  readonly channelSizes: Readonly<{ readonly sq1: number; readonly sq2: number; readonly tri: number }>;
  readonly totalScoreBytes: number;
  readonly maxScoreBytes: number;
  readonly songSlotsPatched: number;
  readonly optimization?: OptimizationStats;
}

/**
 * Validates that `rom` is a usable NES ROM large enough to contain FF1 Bank 0D's score table
 * and score data ($8000-$9D9F), returning the detected header size (16 for iNES, 0 for raw PRG).
 */
export function detectFf1RomHeaderSize(rom: Uint8Array): number {
  const hasInesMagic =
    rom.length >= FF1_INES_HEADER_SIZE &&
    rom[0] === 0x4e && // 'N'
    rom[1] === 0x45 && // 'E'
    rom[2] === 0x53 && // 'S'
    rom[3] === 0x1a;

  let headerSize: number;
  if (hasInesMagic) {
    headerSize = FF1_INES_HEADER_SIZE;
  } else if (rom.length >= 0x40000 && rom.length % 0x4000 === 0) {
    headerSize = 0;
  } else {
    throw new RomPatchError(
      'Invalid NES ROM file: expected an iNES (.nes) ROM starting with the NES header.',
    );
  }

  const requiredBytes =
    headerSize + FF1_BANK_0D_PRG_OFFSET + FF1_SCORE_TABLE_BYTES + FF1_SCORE_DATA_MAX_BYTES;
  if (rom.length < requiredBytes) {
    throw new RomPatchError(
      `ROM is too small (${rom.length.toLocaleString()} B; expected at least ${requiredBytes.toLocaleString()} B for FF1 Bank 0D).`,
    );
  }

  return headerSize;
}

/**
 * Compiles `song` contiguously starting at CPU `$8100` (with optimization enabled by default),
 * writes the 3-channel pointers into all 32 song slots (`$8000-$80FF` / `0x34010-0x3410F`),
 * and writes the score bytes immediately after at `$8100` (`0x34110`).
 *
 * Empty channels automatically point to a shared 5-byte silent loop (`$FE $C0 $D0 <self>`)
 * so `Music_NewSong` primes all 3 channels safely on real NES hardware.
 */
export function patchFf1RomWithSong(
  baseRom: Uint8Array,
  song: Song,
  options: { readonly optimize?: boolean } = {},
): RomPatchResult {
  const headerSize = detectFf1RomHeaderSize(baseRom);
  const optimize = options.optimize ?? true;

  // Pass 1: compile with temporary bases to measure exact byte length of each channel.
  const probe = compileSong(song, { optimize });
  const lenSq1 = probe.tracks.sq1.length;
  const lenSq2 = probe.tracks.sq2.length;
  const lenTri = probe.tracks.tri.length;

  if (lenSq1 === 0 && lenSq2 === 0 && lenTri === 0) {
    throw new RomPatchError('Cannot write an empty song to ROM — add at least one note first.');
  }

  // Pack active channels contiguously from $8100.
  let cursor = FF1_SCORE_DATA_CPU_BASE;
  const baseSq1 = cursor;
  cursor += lenSq1;
  const baseSq2 = cursor;
  cursor += lenSq2;
  const baseTri = cursor;
  cursor += lenTri;

  const hasEmptyChannel = lenSq1 === 0 || lenSq2 === 0 || lenTri === 0;
  const silentStubAddr = cursor;
  const silentStubBytes = hasEmptyChannel ? 5 : 0;
  const totalScoreBytes = cursor - FF1_SCORE_DATA_CPU_BASE + silentStubBytes;

  if (totalScoreBytes > FF1_SCORE_DATA_MAX_BYTES) {
    throw new RomPatchError(
      `Compiled song is ${totalScoreBytes.toLocaleString()} B, exceeding FF1 Bank 0D's ${FF1_SCORE_DATA_MAX_BYTES.toLocaleString()} B score limit.`,
    );
  }

  // Pass 2: recompile with exact final in-ROM CPU base addresses so all $D0-$D7 pointers match.
  const targetBases: TrackPointers = {
    sq1: lenSq1 > 0 ? baseSq1 : silentStubAddr,
    sq2: lenSq2 > 0 ? baseSq2 : silentStubAddr,
    tri: lenTri > 0 ? baseTri : silentStubAddr,
  };
  const compiled = compileSong(song, { targetBases, optimize });

  const patched = baseRom.slice();
  const tableRomOffset = headerSize + FF1_BANK_0D_PRG_OFFSET;
  const dataRomOffset = tableRomOffset + FF1_SCORE_TABLE_BYTES;

  // Fill all 32 song slots (8 bytes each: sq1 ptr, sq2 ptr, tri ptr, 2 bytes 0x00 padding).
  for (let slot = 0; slot < FF1_SONG_SLOT_COUNT; slot++) {
    const off = tableRomOffset + slot * 8;
    patched[off + 0] = targetBases.sq1 & 0xff;
    patched[off + 1] = (targetBases.sq1 >> 8) & 0xff;
    patched[off + 2] = targetBases.sq2 & 0xff;
    patched[off + 3] = (targetBases.sq2 >> 8) & 0xff;
    patched[off + 4] = targetBases.tri & 0xff;
    patched[off + 5] = (targetBases.tri >> 8) & 0xff;
    patched[off + 6] = 0x00;
    patched[off + 7] = 0x00;
  }

  // Write contiguous channel bytecode starting at $8100 (0x34110 with iNES header).
  let writeOff = dataRomOffset;
  if (lenSq1 > 0) {
    patched.set(compiled.tracks.sq1, writeOff);
    writeOff += compiled.tracks.sq1.length;
  }
  if (lenSq2 > 0) {
    patched.set(compiled.tracks.sq2, writeOff);
    writeOff += compiled.tracks.sq2.length;
  }
  if (lenTri > 0) {
    patched.set(compiled.tracks.tri, writeOff);
    writeOff += compiled.tracks.tri.length;
  }

  // Append shared 5-byte silent loop ($FE $C0 $D0 <restAddr>) if any channel has 0 notes.
  if (hasEmptyChannel) {
    const restAddr = (silentStubAddr + 1) & 0xffff;
    patched[writeOff + 0] = 0xfe;
    patched[writeOff + 1] = 0xc0;
    patched[writeOff + 2] = 0xd0;
    patched[writeOff + 3] = restAddr & 0xff;
    patched[writeOff + 4] = (restAddr >> 8) & 0xff;
  }

  return {
    patchedRom: patched,
    headerSize,
    pointers: targetBases,
    channelSizes: {
      sq1: compiled.tracks.sq1.length,
      sq2: compiled.tracks.sq2.length,
      tri: compiled.tracks.tri.length,
    },
    totalScoreBytes,
    maxScoreBytes: FF1_SCORE_DATA_MAX_BYTES,
    songSlotsPatched: FF1_SONG_SLOT_COUNT,
    ...(compiled.optimization ? { optimization: compiled.optimization } : {}),
  };
}

export function saveBaseRomToLocalStorage(
  rom: Uint8Array,
  fileName: string,
  key: string = DEFAULT_ROM_STORAGE_KEY,
  storage?: StorageLike,
): StoredBaseRom {
  const headerSize = detectFf1RomHeaderSize(rom);
  const target = storage ?? getBrowserLocalStorage();
  if (target) {
    const payload = JSON.stringify({
      fileName,
      base64: uint8ToBase64(rom),
    });
    try {
      target.setItem(key, payload);
    } catch {
      throw new RomPatchError(
        'Could not save ROM to local storage (storage quota exceeded or blocked).',
      );
    }
  }
  return { fileName, bytes: rom, headerSize };
}

export function loadBaseRomFromLocalStorage(
  key: string = DEFAULT_ROM_STORAGE_KEY,
  storage?: StorageLike,
): StoredBaseRom | null {
  const target = storage ?? getBrowserLocalStorage();
  if (!target) return null;

  try {
    const raw = target.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fileName?: unknown; base64?: unknown };
    if (typeof parsed.fileName !== 'string' || typeof parsed.base64 !== 'string') {
      return null;
    }
    const bytes = base64ToUint8(parsed.base64);
    const headerSize = detectFf1RomHeaderSize(bytes);
    return { fileName: parsed.fileName, bytes, headerSize };
  } catch {
    return null;
  }
}

export function clearBaseRomFromLocalStorage(
  key: string = DEFAULT_ROM_STORAGE_KEY,
  storage?: StorageLike,
): void {
  const target = storage ?? getBrowserLocalStorage();
  if (!target) return;
  try {
    target.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

function getBrowserLocalStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted contexts.
  }
  return null;
}

function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
