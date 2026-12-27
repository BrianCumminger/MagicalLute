# AGENTS.md

Guidance for coding agents working in **MagicalLute**.

## Overview

A 100% client-side Vanilla TypeScript + Vite web DAW for composing, auditioning, optimizing, and exporting NES **Final Fantasy 1** music driver bytecode (2A03 Square 1, Square 2, and Triangle channels).

- **Runtime dependencies:** Minimal — uses native Web Audio (`AudioWorklet`), HTML5 Canvas, `<dialog>`, and `localStorage`, plus lazy-loaded `wasm-media-encoders` (prebuilt LAME MP3 & Ogg Vorbis WASM) only when exporting MP3/OGG.
- **Dev toolchain:** TypeScript (`~7.0.2`), Vite (`^8.4.3`), Vitest (`^5.1.2`), and Tauri 2 CLI (`@tauri-apps/cli ^2`) for optional native desktop builds wrapping `dist/`.

## Commands

```bash
npm run dev             # Start Vite dev server (port 5173)
npm test                # Run all Vitest unit tests (once)
npm run build           # Type-check with tsc and build production bundle into dist/
npm run tauri:dev       # Launch Tauri 2 desktop window with Vite HMR
npm run tauri:build:exe # Build standalone native release binary (no installer)
npm run tauri:build     # Build native release binary and OS installers
```

Always run `npm test` and `npm run build` before finishing code changes (and `npm run tauri:build:exe` when modifying `src-tauri/` or desktop build scripts).

## Architecture

| Path | Responsibility |
| --- | --- |
| `src/types/` | Shared domain contracts (`ChannelId`, `TrackPointers`, `ApuRegisterWrite`, `MusicEngine`, `ApuSink`). |
| `src/apu/` | Cycle-accurate NES 2A03 synthesizer (`apu-core.ts`), AudioWorklet processor (`apu-worklet.ts`), and main-thread wrapper (`apu-synth.ts`) with bandpass output filter and master gain. |
| `src/memory/` | 64 KB `VirtualMemory`, space-free hex parser/formatter, loop pointer relocation & out-of-bounds/overlap diagnostics (`relocate.ts`), and track loader (`track-loader.ts`). |
| `src/engine/` | FF1 music driver bytecode interpreter (`ff1-engine.ts`) and exact lookup tables extracted from FF1 `bank_0D.asm` (`ff1-luts.ts`). |
| `src/transport/` | 60.0988 Hz playback scheduler with pitch-preserving speed scaling, seeking, and per-channel gain (`playback-transport.ts`). |
| `src/model/` | Pure song model (`song-types.ts`), multi-section bar grid (`bar-grid.ts`), duration/rest decomposition (`durations.ts`), tempo BPM finder & time-signature note classifier (`tempo-finder.ts`), loop timing (`loop-timing.ts`), compiler (`compiler.ts`), bytecode optimizer (`optimizer.ts`), decompiler (`decompiler.ts`), FF1 Bank 0D ROM patcher (`rom-patcher.ts`), offline WAV/MP3/OGG audio renderer (`wav-exporter.ts`), and JSON/`localStorage` persistence (`persistence.ts`). |
| `src/editor/` | Reactive `SongStore` with Undo/Redo, atomic `batch()`, monophonic note transforms, and auto-save (`song-store.ts`), note/envelope auditioner (`audition.ts`), and built-in demo song (`demo-song.ts`). |
| `src/ui/editor/` | Main DAW UI controller (`index.ts`), HTML templates (`editor.html`, `about.html`, `licenses.html`), canvas renderer (`piano-roll-renderer.ts`), Playback & Envelope event dialogs (`playback-dialog.ts`, `envelope-dialog.ts`), live boundary validator (`event-validation.ts`), and Leland note-value icons (`note-icons.ts`). |
| `src/assets/icons/` | Toolbar SVG icons and `notes/` (extracted Leland SMuFL glyphs + `LICENSE-LELAND.txt`). |
| `src-tauri/` | Minimal Tauri 2 Rust desktop shell (`tauri.conf.json`, `Cargo.toml`, `capabilities/`, desktop `icons/`) wrapping `dist/` directly. |
| `scripts/run-tauri.mjs` | Cross-platform Tauri CLI launcher that prepends `~/.cargo/bin` and auto-loads MSVC x64 + Windows SDK on Windows when `link.exe` is shadowed. |

## FF1 Music Driver & Model Invariants

- **Playable pitch ranges (sounding MIDI):**
  - `sq1` / `sq2`: `C3 (48)` .. `B6 (95)`
  - `tri`: `C2 (36)` .. `B5 (83)` (Triangle clocks an octave below Squares on 2A03)
- **Monophony:** Each channel is strictly monophonic; overlapping edits trim or replace prior notes via `mergeMonophonicNotes`.
- **Durations & Tempos:** Valid note/rest lengths come strictly from `LUT_NOTE_LENGTHS[0..5]` (opcodes `$F9–$FE`). Gaps between notes are auto-decomposed into rests on compile.
- **Square vs. Triangle rests:** On `sq1`/`sq2`, `$C0–$CF` rests sustain the previous note's envelope without muting or re-triggering. On `tri`, rests actively mute `$4008`. Never merge Square re-triggers or absorb Triangle rests.
- **Loops & Stops:**
  - FF1 supports only one finite-loop counter per channel, so `$D1–$D7` loops cannot nest inside each other (they may nest inside `$D0`).
  - Songs without a `$D0` loop append an implicit `$FF` stop; in ROM exports, empty channels must point to a 5-byte silent loop (`$FE $C0 $D0 <self>`) because FF1 primes all 3 channels unconditionally.
- **Address conventions:**
  - Internal playback memory always uses fixed 4 KB slots (`$8000` / `$9000` / `$A000`).
  - Default UI Import/Export base addresses are `$8100` / `$8600` / `$8B00`.
  - FF1 Bank 0D ROM patching writes all 32 8-byte song pointers at `$8000–$80FF` (`0x34010–0x3410F` with 16-byte iNES header) and packs optimized score data from `$8100` up to `$9D9F` (7,328 bytes max).
- **Optimizer parity:** Any optimization added to `src/model/optimizer.ts` or `src/model/compiler.ts` must preserve frame-for-frame APU register output verified through `Ff1MusicEngine` in `src/model/model.test.ts`.
- **Multi-section bar lines:** `song.barEvents` (`{ frame, barFrames, offsetFrames, subdivisions, beatUnit }`) is the source of truth; `barFrames`, `barOffsetFrames`, and `beatDivisions` mirror `barEvents[0]` for backward compatibility with older `.ff1song.json` files.
- **Project JSON (`.ff1song.json`):** `serializeSong()` strips ephemeral runtime `id`s from notes/finite loops and embeds 0-based (`baseAddress: 0`) optimized FF1 bytecode under `compiled` (using `FEC0D00100` for empty channels) for direct use in FF1 Randomizer resource packs; `localStorage` auto-saves pass `{ includeCompiled: false }` for speed.

## Code & UI Conventions

- **Web & Tauri parity:** Keep `src/` 100% browser-native with no required Tauri runtime APIs and preserve `base: './'` in `vite.config.ts` so the GitHub Pages web build (`.github/workflows/deploy.yml`) and Tauri 2 desktop build share the exact same `dist/` output.

- **No inline HTML strings in `.ts`:** Keep HTML markup in `.html` files imported via `?raw` and mounted with `mountTemplate()` (`src/ui/template.ts`).
- **TypeScript compiler settings (`tsconfig.json`):** `strict`, `noUnusedLocals`, `noUnusedParameters`, `erasableSyntaxOnly`, `verbatimModuleSyntax`. Because `lib` is `["ES2023", "DOM"]` (without `DOM.Iterable`), wrap `querySelectorAll(...)` in `Array.from(...)` when using `for...of`.
- **Styling (`src/style.css`):**
  - Reuse shared base primitives: `.ui-surface`, `.btn`, and `.ui-field`.
  - Keep square borders (`--radius-ui: 0px`) on all DOM controls and surfaces; only canvas Song Event callout pills use rounded corners with sharp anchor pointers.
  - Check existing user styling before modifying `src/style.css` or `src/ui/editor/piano-roll-renderer.ts` (e.g., customized Tempo chip fill color and collapsible drawer margins).
- **State, Undo & Recompilation (`SongStore`):**
  - Drag/move/resize/insert gestures must preview non-destructively and commit once on `mouseup` (`Escape` cancels).
  - Multi-step mutations (such as moving an event via remove + set) must be wrapped in `store.batch(...)` so a single Undo restores the prior state cleanly.
  - Purely visual/mix edits (title, channel visibility modes, bar-line sections) must set `needsRecompile = false` so live playback is never interrupted.
- **Modals & Keyboard UX:**
  - Add every new `<dialog>` to `isAnyModalOpen()` in `src/ui/editor/index.ts` to block background piano-roll hover previews and keyboard shortcuts while open.
  - Render live validation warnings in a floating `.dialog-warning-pane` below the dialog so appearing/disappearing warnings never shift dialog buttons vertically.
  - Range sliders blur on mouse release so `Space` and other shortcuts work immediately afterward.

## Third-Party Assets

- `src/assets/icons/notes/*.svg` — Extracted glyph outlines from MuseScore's *Leland* font (**SIL OFL 1.1**, full license in `LICENSE-LELAND.txt`).
- `src/assets/icons/*.svg` — Toolbar/transport icons from *Material Symbols* (**Apache-2.0**), *Material Design Icons* (**Apache-2.0**), and *IconOven* (**MIT**) via Iconify.
- Update `src/ui/editor/licenses.html` whenever adding or removing third-party assets.
