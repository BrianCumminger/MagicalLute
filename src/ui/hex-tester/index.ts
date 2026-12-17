import type { ApuSynth } from '../../apu/index.ts';
import {
  FIXED_CHANNEL_BASE,
  formatHexAddress,
  loadHexTracks,
  parseHexBytes,
} from '../../memory/index.ts';
import type { PlaybackTransport, TransportState } from '../../transport/index.ts';
import { CHANNELS, type ChannelId } from '../../types/index.ts';
import { mountTemplate } from '../template.ts';
import { mountTransportBar } from '../transport-bar/index.ts';
import templateHtml from './hex-tester.html?raw';

interface DemoSong {
  readonly sq1Base: string;
  readonly sq2Base: string;
  readonly triBase: string;
  readonly sq1Hex: string;
  readonly sq2Hex: string;
  readonly triHex: string;
}

const DEMO_SONG: DemoSong = {
  sq1Base: '8000',
  sq2Base: '9000',
  triBase: 'A000',
  sq1Hex:
    '; Ascending arpeggio\n' +
    'FE E0 F8 05\n' +
    'D9 07 27 47 77 DA 07 27 47 77 D1 04 80\n' +
    'D8 97 B7 D9 07 47 97 B7 DA 07 47 D1 11 80\n' +
    'D0 04 80',
  sq2Hex:
    '; Melody harmony\n' +
    'FE E8 F8 0A\n' +
    'DA 43 75 45 23 03 43 25 05 D9 B3 93\n' +
    'D0 04 90',
  triHex:
    '; Bassline with rests\n' +
    'FE\n' +
    'D9 04 C7 04 C7 D1 01 A0\n' +
    'D8 94 C7 94 C7 D1 09 A0\n' +
    'D0 01 A0',
};

export interface HexTesterOptions {
  readonly transport: PlaybackTransport;
  readonly apu: ApuSynth;
}

export function mountHexTester(container: HTMLElement, options: HexTesterOptions): () => void {
  const { transport, apu } = options;

  mountTemplate(container, templateHtml);

  const addrInputs: Record<ChannelId, HTMLInputElement> = {
    sq1: container.querySelector<HTMLInputElement>('[data-addr="sq1"]')!,
    sq2: container.querySelector<HTMLInputElement>('[data-addr="sq2"]')!,
    tri: container.querySelector<HTMLInputElement>('[data-addr="tri"]')!,
  };

  const hexInputs: Record<ChannelId, HTMLTextAreaElement> = {
    sq1: container.querySelector<HTMLTextAreaElement>('[data-hex="sq1"]')!,
    sq2: container.querySelector<HTMLTextAreaElement>('[data-hex="sq2"]')!,
    tri: container.querySelector<HTMLTextAreaElement>('[data-hex="tri"]')!,
  };

  const muteInputs: Record<ChannelId, HTMLInputElement> = {
    sq1: container.querySelector<HTMLInputElement>('[data-mute="sq1"]')!,
    sq2: container.querySelector<HTMLInputElement>('[data-mute="sq2"]')!,
    tri: container.querySelector<HTMLInputElement>('[data-mute="tri"]')!,
  };

  const telemetryEls: Record<ChannelId, HTMLElement> = {
    sq1: container.querySelector<HTMLElement>('[data-telemetry="sq1"]')!,
    sq2: container.querySelector<HTMLElement>('[data-telemetry="sq2"]')!,
    tri: container.querySelector<HTMLElement>('[data-telemetry="tri"]')!,
  };

  const byteCountEls: Record<ChannelId, HTMLElement> = {
    sq1: container.querySelector<HTMLElement>('[data-byte-count="sq1"]')!,
    sq2: container.querySelector<HTMLElement>('[data-byte-count="sq2"]')!,
    tri: container.querySelector<HTMLElement>('[data-byte-count="tri"]')!,
  };

  const loadPlayBtn = container.querySelector<HTMLButtonElement>('[data-action="load-play"]')!;
  const loadOnlyBtn = container.querySelector<HTMLButtonElement>('[data-action="load-only"]')!;
  const loadDemoBtn = container.querySelector<HTMLButtonElement>('[data-action="load-demo"]')!;
  const clearAllBtn = container.querySelector<HTMLButtonElement>('[data-action="clear-all"]')!;
  const loaderStatusEl = container.querySelector<HTMLElement>('[data-loader-status]')!;
  const transportRoot = container.querySelector<HTMLElement>('[data-transport-root]')!;

  let dirty = true;

  function syncByteCounts(): void {
    for (const ch of CHANNELS) {
      try {
        const len = parseHexBytes(hexInputs[ch].value).length;
        byteCountEls[ch].textContent = `${len} B`;
      } catch {
        byteCountEls[ch].textContent = 'Invalid hex';
      }
    }
  }

  function loadCurrentInputs(): boolean {
    syncByteCounts();

    try {
      const loaded = loadHexTracks({
        sq1Hex: hexInputs.sq1.value,
        sq2Hex: hexInputs.sq2.value,
        triHex: hexInputs.tri.value,
        sq1BaseHex: addrInputs.sq1.value,
        sq2BaseHex: addrInputs.sq2.value,
        triBaseHex: addrInputs.tri.value,
      });

      transport.load(loaded.memory, loaded.pointers, loaded.active);
      dirty = false;

      loaderStatusEl.classList.remove('is-error');
      loaderStatusEl.textContent =
        `Loaded — SQ1: ${loaded.layout.sq1.length} B ($${formatHexAddress(loaded.sourceBases.sq1)} -> $8000), ` +
        `SQ2: ${loaded.layout.sq2.length} B ($${formatHexAddress(loaded.sourceBases.sq2)} -> $9000), ` +
        `TRI: ${loaded.layout.tri.length} B ($${formatHexAddress(loaded.sourceBases.tri)} -> $A000).`;
      return true;
    } catch (err) {
      loaderStatusEl.classList.add('is-error');
      loaderStatusEl.textContent = `Load error: ${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  function applyDemoSong(): void {
    addrInputs.sq1.value = DEMO_SONG.sq1Base;
    addrInputs.sq2.value = DEMO_SONG.sq2Base;
    addrInputs.tri.value = DEMO_SONG.triBase;
    hexInputs.sq1.value = DEMO_SONG.sq1Hex;
    hexInputs.sq2.value = DEMO_SONG.sq2Hex;
    hexInputs.tri.value = DEMO_SONG.triHex;
    dirty = true;
    loadCurrentInputs();
  }

  function renderTelemetry(state: TransportState): void {
    const res = state.lastResult;
    if (res?.error) {
      loaderStatusEl.classList.add('is-error');
      loaderStatusEl.textContent = `Engine error: ${res.error}`;
    }

    for (const ch of CHANNELS) {
      muteInputs[ch].checked = state.muted[ch];
      const t = res?.channels[ch];
      if (!t || !t.active) {
        telemetryEls[ch].textContent = 'Inactive';
        continue;
      }
      telemetryEls[ch].textContent =
        `PC $${formatHexAddress(t.scorePtr)} | Vol ${t.volume.toString(16).toUpperCase()} | ` +
        `Oct ${t.octave} | Len ${t.lengthRemaining} | Loop ${t.loopCounter}`;
    }
  }

  for (const ch of CHANNELS) {
    hexInputs[ch].addEventListener('input', () => {
      dirty = true;
      syncByteCounts();
    });
    addrInputs[ch].addEventListener('input', () => {
      dirty = true;
    });
    muteInputs[ch].addEventListener('change', () => {
      transport.setChannelMuted(ch, muteInputs[ch].checked);
    });
  }

  loadOnlyBtn.addEventListener('click', () => {
    loadCurrentInputs();
  });

  loadPlayBtn.addEventListener('click', () => {
    if (loadCurrentInputs()) {
      void transport.play();
    }
  });

  loadDemoBtn.addEventListener('click', () => {
    applyDemoSong();
  });

  clearAllBtn.addEventListener('click', () => {
    transport.stop();
    for (const ch of CHANNELS) {
      hexInputs[ch].value = '';
      addrInputs[ch].value = formatHexAddress(FIXED_CHANNEL_BASE[ch]);
    }
    dirty = true;
    syncByteCounts();
    loaderStatusEl.classList.remove('is-error');
    loaderStatusEl.textContent = 'Cleared.';
  });

  const unmountTransport = mountTransportBar(transportRoot, {
    transport,
    apu,
    onRequestPlay: () => {
      if (dirty || !transport.getState().loaded) {
        return loadCurrentInputs();
      }
      return true;
    },
  });

  const unsubscribe = transport.subscribe(renderTelemetry);

  applyDemoSong();

  return () => {
    unsubscribe();
    unmountTransport();
  };
}
