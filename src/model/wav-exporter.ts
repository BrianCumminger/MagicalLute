import { ApuCore } from '../apu/apu-core.ts';
import { Ff1MusicEngine, NTSC_FRAME_RATE } from '../engine/index.ts';
import { CHANNELS, type ChannelId } from '../types/index.ts';
import { compileSong } from './compiler.ts';
import { expandedSpanLength } from './loop-timing.ts';
import type { Song } from './song-types.ts';

export const DEFAULT_WAV_SAMPLE_RATE = 44_100;
export const DEFAULT_WAV_LOOP_COUNT = 1;
export const DEFAULT_WAV_FADEOUT_SECONDS = 10;
export const DEFAULT_WAV_FINITE_TAIL_SECONDS = 3;

export type Mp3BitrateKbps = 96 | 128 | 160 | 192 | 256 | 320;
export const DEFAULT_MP3_BITRATE_KBPS: Mp3BitrateKbps = 192;
const VALID_MP3_BITRATES = new Set<number>([96, 128, 160, 192, 256, 320]);

export type OggVbrQuality = 0 | 2 | 4 | 6;
export const DEFAULT_OGG_VBR_QUALITY: OggVbrQuality = 4;
const VALID_OGG_QUALITIES = new Set<number>([0, 2, 4, 6]);
/** Approximate mono Vorbis average bitrate (kbps) per VBR quality setting for size estimates. */
const OGG_MONO_EST_KBPS: Readonly<Record<OggVbrQuality, number>> = {
  0: 45,
  2: 65,
  4: 90,
  6: 125,
};

const WASM_ENCODE_CHUNK_SAMPLES = 8192;

/** Brief trailing zero-padding after a fadeout reaches 0 so media players don't clip EOF. */
const FADEOUT_TRAILING_SILENCE_SECONDS = 0.15;
/** Hard safety ceiling on finite song engine frames (20 minutes at 60.0988 Hz). */
const MAX_FINITE_ENGINE_FRAMES = 72_000;

/** Matches ApuSynth's default live Web Audio bandpass filter (90 Hz HPF + 8500 Hz LPF, Q = 0.707). */
const FILTER_HIGHPASS_HZ = 90;
const FILTER_LOWPASS_HZ = 8500;
const FILTER_Q = 0.707;

export class WavExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavExportError';
  }
}

export interface WavExportOptions {
  /** Output PCM sample rate in Hz. Default: 44100. */
  readonly sampleRate?: number;
  /**
   * For songs with an infinite `$D0` loop: number of full passes of the loop body
   * to play at full volume before beginning the fadeout. Default: 1.
   */
  readonly loopCount?: number;
  /**
   * For songs with an infinite `$D0` loop: fadeout length in seconds. Default: 10.
   */
  readonly fadeOutSeconds?: number;
  /**
   * For finite (non-looping `$FF`) songs: seconds to render after the final note event / `$FF`.
   * Default: 3.
   */
  readonly tailSeconds?: number;
  /** Optional per-channel output gains (0..1). Defaults to full volume (1) for all 3 channels. */
  readonly channelGains?: Readonly<Partial<Record<ChannelId, number>>>;
  /** Apply the same 90 Hz - 8500 Hz bandpass output filter used by live playback. Default: true. */
  readonly applyFilter?: boolean;
}

export interface WavTimingEstimate {
  readonly hasInfiniteLoop: boolean;
  readonly introFrames: number;
  readonly loopBodyFrames: number;
  readonly fullVolumeFrames: number;
  readonly introSeconds: number;
  readonly loopBodySeconds: number;
  readonly fullVolumeSeconds: number;
  readonly fadeOutSeconds: number;
  readonly tailSeconds: number;
  readonly totalSeconds: number;
  readonly sampleRate: number;
  readonly estimatedBytes: number;
}

export interface WavExportResult {
  readonly wavBytes: Uint8Array;
  readonly sampleRate: number;
  readonly totalSamples: number;
  readonly totalSeconds: number;
  readonly peakAmplitude: number;
  readonly timing: WavTimingEstimate;
}

export interface Mp3ExportOptions extends WavExportOptions {
  /** Constant MP3 bitrate in kbps. Default: 192. */
  readonly bitrateKbps?: Mp3BitrateKbps;
}

export interface Mp3ExportResult {
  readonly mp3Bytes: Uint8Array;
  readonly bitrateKbps: Mp3BitrateKbps;
  readonly sampleRate: number;
  readonly totalSamples: number;
  readonly totalSeconds: number;
  readonly peakAmplitude: number;
  readonly timing: WavTimingEstimate;
}

export interface OggExportOptions extends WavExportOptions {
  /** Ogg Vorbis VBR quality level (q0, q2, q4, or q6). Default: 4. */
  readonly vbrQuality?: OggVbrQuality;
}

export interface OggExportResult {
  readonly oggBytes: Uint8Array;
  readonly vbrQuality: OggVbrQuality;
  readonly sampleRate: number;
  readonly totalSamples: number;
  readonly totalSeconds: number;
  readonly peakAmplitude: number;
  readonly timing: WavTimingEstimate;
}

interface RenderedPcm {
  readonly pcm: Float32Array;
  readonly sampleRate: number;
  readonly peakAmplitude: number;
  readonly timing: WavTimingEstimate;
}

interface BiquadState {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

function clampSampleRate(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAV_SAMPLE_RATE;
  return Math.max(8_000, Math.min(96_000, Math.round(raw)));
}

function clampLoopCount(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAV_LOOP_COUNT;
  return Math.max(1, Math.min(20, Math.round(raw)));
}

function clampFadeOutSeconds(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAV_FADEOUT_SECONDS;
  return Math.max(0, Math.min(60, raw));
}

function clampTailSeconds(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAV_FINITE_TAIL_SECONDS;
  return Math.max(0, Math.min(30, raw));
}

function clampMp3Bitrate(raw?: number): Mp3BitrateKbps {
  if (raw !== undefined && VALID_MP3_BITRATES.has(raw)) {
    return raw as Mp3BitrateKbps;
  }
  return DEFAULT_MP3_BITRATE_KBPS;
}

/** Estimates encoded CBR MP3 byte size for a given duration and bitrate. */
export function estimateMp3Bytes(totalSeconds: number, bitrateKbps: Mp3BitrateKbps): number {
  return Math.max(0, Math.round((totalSeconds * bitrateKbps * 1000) / 8));
}

function clampOggVbrQuality(raw?: number): OggVbrQuality {
  if (raw !== undefined && VALID_OGG_QUALITIES.has(raw)) {
    return raw as OggVbrQuality;
  }
  return DEFAULT_OGG_VBR_QUALITY;
}

/** Estimates encoded mono Ogg Vorbis VBR byte size for a given duration and quality level. */
export function estimateOggBytes(totalSeconds: number, vbrQuality: OggVbrQuality): number {
  const estKbps = OGG_MONO_EST_KBPS[vbrQuality] ?? OGG_MONO_EST_KBPS[DEFAULT_OGG_VBR_QUALITY];
  return Math.max(0, Math.round((totalSeconds * estKbps * 1000) / 8));
}

function computeSongTotalTimelineFrames(song: Song): number {
  if (song.loop !== null) {
    return song.loop.endFrame;
  }
  let maxEnd = 0;
  for (const ch of CHANNELS) {
    for (const note of song.tracks[ch].notes) {
      const end = note.startFrame + note.durationFrames;
      if (end > maxEnd) maxEnd = end;
    }
  }
  for (const fl of song.finiteLoops) {
    if (fl.endFrame > maxEnd) maxEnd = fl.endFrame;
  }
  return maxEnd;
}

/**
 * Computes the expected timing and file size of a WAV export without rendering audio,
 * suitable for live UI previews inside the Export WAV dialog.
 */
export function estimateWavExportTiming(
  song: Song,
  options: WavExportOptions = {},
): WavTimingEstimate {
  const sampleRate = clampSampleRate(options.sampleRate);
  const totalTimeline = computeSongTotalTimelineFrames(song);
  const activeFiniteLoops = song.finiteLoops.filter((fl) => fl.endFrame <= totalTimeline);

  if (song.loop !== null) {
    const loopCount = clampLoopCount(options.loopCount);
    const fadeOutSeconds = clampFadeOutSeconds(options.fadeOutSeconds);
    const introFrames = expandedSpanLength(0, song.loop.startFrame, activeFiniteLoops);
    const loopBodyFrames = expandedSpanLength(
      song.loop.startFrame,
      song.loop.endFrame,
      activeFiniteLoops,
    );
    const fullVolumeFrames = introFrames + loopCount * loopBodyFrames;
    const fullVolumeSeconds = fullVolumeFrames / NTSC_FRAME_RATE;
    const endPad = fadeOutSeconds > 0 ? FADEOUT_TRAILING_SILENCE_SECONDS : 0;
    const totalSeconds = fullVolumeSeconds + fadeOutSeconds + endPad;
    const totalSamples = Math.round(totalSeconds * sampleRate);

    return {
      hasInfiniteLoop: true,
      introFrames,
      loopBodyFrames,
      fullVolumeFrames,
      introSeconds: introFrames / NTSC_FRAME_RATE,
      loopBodySeconds: loopBodyFrames / NTSC_FRAME_RATE,
      fullVolumeSeconds,
      fadeOutSeconds,
      tailSeconds: endPad,
      totalSeconds,
      sampleRate,
      estimatedBytes: 44 + totalSamples * 2,
    };
  }

  const tailSeconds = clampTailSeconds(options.tailSeconds);
  const fullVolumeFrames = expandedSpanLength(0, totalTimeline, activeFiniteLoops);
  const fullVolumeSeconds = fullVolumeFrames / NTSC_FRAME_RATE;
  const totalSeconds = fullVolumeSeconds + tailSeconds;
  const totalSamples = Math.round(totalSeconds * sampleRate);

  return {
    hasInfiniteLoop: false,
    introFrames: 0,
    loopBodyFrames: 0,
    fullVolumeFrames,
    introSeconds: 0,
    loopBodySeconds: 0,
    fullVolumeSeconds,
    fadeOutSeconds: 0,
    tailSeconds,
    totalSeconds,
    sampleRate,
    estimatedBytes: 44 + totalSamples * 2,
  };
}

/**
 * Renders `song` offline through the exact `Ff1MusicEngine` and cycle-accurate `ApuCore`
 * (+ matching 90 Hz - 8500 Hz bandpass filter) into normalized mono float PCM samples.
 */
function renderSongToPcm(
  song: Song,
  options: WavExportOptions = {},
): RenderedPcm {
  const hasAnyNotes = CHANNELS.some((ch) => song.tracks[ch].notes.length > 0);
  if (!hasAnyNotes) {
    throw new WavExportError('Cannot export an empty song — add at least one note first.');
  }

  const compiled = compileSong(song, { optimize: false });
  const timing = estimateWavExportTiming(song, options);
  const sampleRate = timing.sampleRate;
  const samplesPerFrame = sampleRate / NTSC_FRAME_RATE;
  const applyFilter = options.applyFilter ?? true;

  const engine = new Ff1MusicEngine();
  engine.load(compiled.loaded.memory, compiled.loaded.pointers, compiled.loaded.active);

  const apu = new ApuCore(sampleRate);
  for (const ch of CHANNELS) {
    const gain = options.channelGains?.[ch];
    if (gain !== undefined) {
      apu.setChannelGain(ch, gain);
    }
  }

  const hpf = createHighpassBiquad(
    sampleRate,
    Math.min(FILTER_HIGHPASS_HZ, sampleRate * 0.45),
    FILTER_Q,
  );
  const lpf =
    FILTER_LOWPASS_HZ < sampleRate * 0.45
      ? createLowpassBiquad(sampleRate, FILTER_LOWPASS_HZ, FILTER_Q)
      : null;

  const fullVolumeSamples = Math.round(timing.fullVolumeFrames * samplesPerFrame);
  const fadeOutSamples = timing.hasInfiniteLoop ? Math.round(timing.fadeOutSeconds * sampleRate) : 0;
  const tailSamples = Math.round(timing.tailSeconds * sampleRate);

  let totalSamples: number;
  if (timing.hasInfiniteLoop) {
    totalSamples = fullVolumeSamples + fadeOutSamples + tailSamples;
  } else {
    // Allow 2 extra frames of headroom for Ff1MusicEngine's 1-frame $FF stopPending flush
    // so the full requested `tailSeconds` is always rendered after the song stops.
    totalSamples = fullVolumeSamples + Math.ceil(samplesPerFrame * 2) + tailSamples;
  }

  const pcm = new Float32Array(Math.max(1, totalSamples));

  let sampleCursor = 0;
  let frameAccumulator = 0;

  const renderChunk = (count: number): void => {
    if (count <= 0 || sampleCursor >= pcm.length) return;
    const clampedCount = Math.min(count, pcm.length - sampleCursor);
    const slice = pcm.subarray(sampleCursor, sampleCursor + clampedCount);
    apu.render(slice);
    if (applyFilter) {
      applyBiquadInPlace(hpf, slice);
      if (lpf) applyBiquadInPlace(lpf, slice);
    }
    sampleCursor += clampedCount;
  };

  if (timing.hasInfiniteLoop) {
    // Render through full-volume passes + fadeout while keeping the engine running seamlessly.
    const activeEndSample = fullVolumeSamples + fadeOutSamples;
    while (sampleCursor < activeEndSample) {
      const res = engine.stepFrame();
      if (res.writes.length > 0) {
        apu.writeRegisters(res.writes);
      }
      frameAccumulator += samplesPerFrame;
      const targetSample = Math.min(activeEndSample, Math.round(frameAccumulator));
      renderChunk(targetSample - sampleCursor);
      if (res.stopped) {
        break;
      }
    }

    // Brief zero-tail after fadeout reaches 0.
    if (sampleCursor < pcm.length) {
      apu.silenceAll();
      renderChunk(pcm.length - sampleCursor);
    }
  } else {
    // Finite song: step engine until `$FF` stops it (with a hard safety bound so malformed data never hangs).
    const maxEngineFrames = Math.min(MAX_FINITE_ENGINE_FRAMES, timing.fullVolumeFrames + 120);
    let steppedFrames = 0;
    while (!engine.isStopped() && steppedFrames < maxEngineFrames && sampleCursor < pcm.length) {
      const res = engine.stepFrame();
      if (res.writes.length > 0) {
        apu.writeRegisters(res.writes);
      }
      steppedFrames++;
      frameAccumulator += samplesPerFrame;
      const targetSample = Math.min(pcm.length, Math.round(frameAccumulator));
      renderChunk(targetSample - sampleCursor);
    }

    // Ensure APU is silenced after song end, then render configured tail seconds.
    apu.silenceAll();
    const targetEnd = Math.min(pcm.length, sampleCursor + tailSamples);
    while (sampleCursor < targetEnd) {
      const chunk = Math.min(2048, targetEnd - sampleCursor);
      renderChunk(chunk);
    }

    // If actual stop happened earlier than estimated, trim trailing unrendered samples cleanly.
    const usedSamples = sampleCursor;
    const finalPcm = usedSamples < pcm.length ? pcm.subarray(0, usedSamples) : pcm;
    const peak = normalizePcmInPlace(finalPcm);
    return {
      pcm: finalPcm,
      sampleRate,
      peakAmplitude: peak,
      timing: {
        ...timing,
        totalSeconds: finalPcm.length / sampleRate,
        estimatedBytes: 44 + finalPcm.length * 2,
      },
    };
  }

  // Normalize full-volume region cleanly before applying the fadeout envelope so fadeout stays exact.
  const peak = normalizePcmInPlace(pcm);

  if (fadeOutSamples > 0) {
    const fadeStart = fullVolumeSamples;
    const fadeEnd = Math.min(pcm.length, fadeStart + fadeOutSamples);
    for (let i = fadeStart; i < fadeEnd; i++) {
      const progress = (i - fadeStart) / fadeOutSamples;
      pcm[i] *= 1 - progress;
    }
    for (let i = fadeEnd; i < pcm.length; i++) {
      pcm[i] = 0;
    }
  }

  return { pcm, sampleRate, peakAmplitude: peak, timing };
}

/**
 * Renders `song` offline into a 16-bit mono PCM WAV file.
 */
export function renderSongToWav(
  song: Song,
  options: WavExportOptions = {},
): WavExportResult {
  const rendered = renderSongToPcm(song, options);
  const wavBytes = encodeMonoPcm16Wav(rendered.pcm, rendered.sampleRate);
  return {
    wavBytes,
    sampleRate: rendered.sampleRate,
    totalSamples: rendered.pcm.length,
    totalSeconds: rendered.pcm.length / rendered.sampleRate,
    peakAmplitude: rendered.peakAmplitude,
    timing: {
      ...rendered.timing,
      estimatedBytes: wavBytes.length,
    },
  };
}

let mp3EncoderPromise: Promise<Awaited<ReturnType<typeof import('wasm-media-encoders').createMp3Encoder>>> | null = null;
let oggEncoderPromise: Promise<Awaited<ReturnType<typeof import('wasm-media-encoders').createOggEncoder>>> | null = null;

async function getSharedMp3Encoder() {
  if (!mp3EncoderPromise) {
    mp3EncoderPromise = import('wasm-media-encoders').then((mod) => mod.createMp3Encoder());
  }
  return mp3EncoderPromise;
}

async function getSharedOggEncoder() {
  if (!oggEncoderPromise) {
    oggEncoderPromise = import('wasm-media-encoders').then((mod) => mod.createOggEncoder());
  }
  return oggEncoderPromise;
}

function encodeMonoWithWasmEncoder(
  encoder: { encode(samples: readonly Float32Array[]): Uint8Array; finalize(): Uint8Array },
  pcm: Float32Array,
): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (let offset = 0; offset < pcm.length; offset += WASM_ENCODE_CHUNK_SAMPLES) {
    const end = Math.min(pcm.length, offset + WASM_ENCODE_CHUNK_SAMPLES);
    const encoded = encoder.encode([pcm.subarray(offset, end)]);
    if (encoded.length > 0) {
      // Buffer returned by wasm-media-encoders is owned by WASM memory and must be copied.
      const copy = encoded.slice();
      chunks.push(copy);
      totalBytes += copy.length;
    }
  }

  const flushed = encoder.finalize();
  if (flushed.length > 0) {
    const copy = flushed.slice();
    chunks.push(copy);
    totalBytes += copy.length;
  }

  const out = new Uint8Array(totalBytes);
  let writeOffset = 0;
  for (const chunk of chunks) {
    out.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }
  return out;
}

/**
 * Renders `song` offline and encodes it as a mono MP3 via the lazy-loaded LAME WASM encoder.
 */
export async function renderSongToMp3(
  song: Song,
  options: Mp3ExportOptions = {},
): Promise<Mp3ExportResult> {
  const bitrateKbps = clampMp3Bitrate(options.bitrateKbps);
  const rendered = renderSongToPcm(song, options);
  const encoder = await getSharedMp3Encoder();

  encoder.configure({
    sampleRate: rendered.sampleRate,
    channels: 1,
    bitrate: bitrateKbps,
  });

  const mp3Bytes = encodeMonoWithWasmEncoder(encoder, rendered.pcm);

  return {
    mp3Bytes,
    bitrateKbps,
    sampleRate: rendered.sampleRate,
    totalSamples: rendered.pcm.length,
    totalSeconds: rendered.pcm.length / rendered.sampleRate,
    peakAmplitude: rendered.peakAmplitude,
    timing: {
      ...rendered.timing,
      estimatedBytes: mp3Bytes.length,
    },
  };
}

/**
 * Renders `song` offline and encodes it as mono Ogg Vorbis via the lazy-loaded WASM encoder.
 */
export async function renderSongToOgg(
  song: Song,
  options: OggExportOptions = {},
): Promise<OggExportResult> {
  const vbrQuality = clampOggVbrQuality(options.vbrQuality);
  const rendered = renderSongToPcm(song, options);
  const encoder = await getSharedOggEncoder();

  encoder.configure({
    sampleRate: rendered.sampleRate,
    channels: 1,
    vbrQuality,
  });

  const oggBytes = encodeMonoWithWasmEncoder(encoder, rendered.pcm);

  return {
    oggBytes,
    vbrQuality,
    sampleRate: rendered.sampleRate,
    totalSamples: rendered.pcm.length,
    totalSeconds: rendered.pcm.length / rendered.sampleRate,
    peakAmplitude: rendered.peakAmplitude,
    timing: {
      ...rendered.timing,
      estimatedBytes: oggBytes.length,
    },
  };
}

/**
 * Scales `pcm` gently to a consistent listening level (~-1.1 dBFS peak) without clipping
 * or amplifying pure silence. Returns the resulting peak amplitude in [0, 1].
 */
function normalizePcmInPlace(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const abs = Math.abs(pcm[i]);
    if (abs > peak) peak = abs;
  }
  if (peak < 1e-4) return peak;

  const gain = Math.min(2.4, 0.88 / peak);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] *= gain;
  }
  return Math.min(1, peak * gain);
}

/**
 * Encodes mono floating-point PCM samples in `[-1, 1]` as a standard 44-byte-header
 * 16-bit signed little-endian RIFF/WAVE file.
 */
export function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');

  // fmt sub-chunk (PCM = 1)
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data sub-chunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** RBJ Audio EQ Cookbook 2nd-order high-pass biquad (matches Web Audio BiquadFilterNode). */
function createHighpassBiquad(sampleRate: number, cutoffHz: number, q: number): BiquadState {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosW0) / 2 / a0,
    b1: -(1 + cosW0) / a0,
    b2: (1 + cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
  };
}

/** RBJ Audio EQ Cookbook 2nd-order low-pass biquad (matches Web Audio BiquadFilterNode). */
function createLowpassBiquad(sampleRate: number, cutoffHz: number, q: number): BiquadState {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosW0) / 2 / a0,
    b1: (1 - cosW0) / a0,
    b2: (1 - cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
  };
}

function applyBiquadInPlace(f: BiquadState, samples: Float32Array): void {
  let { x1, x2, y1, y2 } = f;
  const { b0, b1, b2, a1, a2 } = f;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    samples[i] = y0;
  }
  f.x1 = x1;
  f.x2 = x2;
  f.y1 = y1;
  f.y2 = y2;
}
