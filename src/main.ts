import './style.css';
import { ApuSynth } from './apu/index.ts';
import { SongStore } from './editor/index.ts';
import { Ff1MusicEngine } from './engine/index.ts';
import { PlaybackTransport } from './transport/index.ts';
import { mountDawEditor } from './ui/editor/index.ts';
import { APP_VERSION } from './version.ts';

const versionEl = document.querySelector<HTMLElement>('[data-app-version]');
if (versionEl) {
  versionEl.textContent = `build ${APP_VERSION}`;
}

const editorRoot = document.querySelector<HTMLElement>('#view-editor');

if (editorRoot) {
  const apu = new ApuSynth();
  const transport = new PlaybackTransport({
    engine: new Ff1MusicEngine(),
    apu,
    ensureAudioStarted: () => apu.ensureStarted(),
  });
  const songStore = new SongStore();

  mountDawEditor(editorRoot, { store: songStore, transport, apu });
}
