# MagicalLute

*Beautiful music fills the air*

**MagicalLute** is a browser-based piano roll and bytecode optimizer for creating and editing music tracks compatible with the NES Final Fantasy 1 music driver.

[Open MagicalLute now](https://briancumminger.github.io/MagicalLute/)

![Screenshot](src/assets/screenshots/screenshot.png)

## Features
* (hopefully) Intuitive DAW style piano roll interface plus lanes for non-note events
* 100% Vanilla TypeScript that runs clientside with no heavy UI libraries or runtime dependencies
* Exact FF1 music driver emulation - quirks and all
* Live note auditioning
* Full undo/redo with state always saved to local storage
* Gives as much assistance as is reasonable to adhere to FF1 music's unique limitations
* All features of FF1 music are supported: tempo/envelope changes, finite and infinite loops
* Comprehensive tempo selection tool to assist selecting an FF1 tempo table
* Envelope selector previews and auditions available options
* Pitch-preserving playback speed options
* Save/load songs locally in a json format
* Import FF1 song data
* Export FF1 song data with an optimizer that will trim/combine unneeded events and create loops that save space without affecting playback
* Ability to write song to an FF1 ROM for verification

![Envelope Editor](src/assets/screenshots/env.png)
![Tempo Editor](src/assets/screenshots/tempo.png)

If you are transcribing chiptunes from other games you might want to check out [ChipSplit](https://github.com/BrianCumminger/ChipSplit) which I developed in tandem with this app to help myself with this task.

## Building
Install Node.js 20.19+ (or 22.12+)
```shell
npm install     # Install build dependencies
npm run build   # Builds project to dist/
```
Run locally:
```shell
npm run dev     # Start Vite to build/serve locally
```

## License
MagicalLute is released under the [MIT License](LICENSE).

Bundled third-party visual assets (Leland music font glyphs, Material Symbols, Material Design Icons, and IconOven icons) remain under their respective licenses; see the in-app **Licences** dialog for full attributions.
