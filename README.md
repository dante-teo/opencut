# OpenCut

OpenCut is a local video editor and renderer driven by TypeScript. Cut footage,
mix audio, add captions, and build motion graphics in a `.video.ts` file. As you
or a coding agent save edits, Live Preview refreshes the picture and animates
changes on a timeline with filmstrips and audio waveforms.

![Picture clips fly into an empty OpenCut timeline and split in bursts. Four audio tracks fly in and split next.](docs/media/live-preview-demo.gif)

_From a blank project to a layered cut in OpenCut Live Preview. Real edits, shown at 2× speed._

## Install

```sh
brew install dante-teo/tap/opencut
```

See the [installation guide](docs/INSTALL.md) for system requirements,
the bundled SDK, and optional AI model setup.

To use OpenCut with a coding agent, run this from your project directory.

```sh
opencut skills install
```

## Preview and render

Open a `.video.ts` project in the browser and keep editing while Live Preview
watches for saves.

```sh
opencut preview my-video.video.ts --watch --ui
```

Validate the edit, render an exact frame for review, or export the finished video.

```sh
opencut validate my-video.video.ts
opencut preview frame my-video.video.ts --frame 48 --output review.png
opencut render my-video.video.ts --output final.mp4
```

The CLI and TypeScript SDK share the timeline and renderer. Start with a sample
project in the [quick start](docs/README.md).

## Run from source

On macOS, install Node.js 24.12 or later within the 24.x series, pnpm 11.20.0,
Rust and Cargo 1.85 or later, and Apple’s Command Line Tools for Xcode or Xcode
itself. The build compiles the Rust media engine and the macOS native helpers.
Run from the repository root:

```sh
pnpm install
pnpm build
pnpm cli --help
```

Install FFmpeg and ffprobe for rendered previews and video export. See the [full quick start](docs/README.md) for
details.

## Documentation

- [Video-as-Code reference and runnable examples](docs/VIDEO_DEFINITIONS.md)
- [React, SVG, and Anime.js motion graphics](docs/GRAPHICS.md#animejs-motion-graphics)
- [Media preprocessing recipes](docs/VIDEO_DEFINITIONS.md#media-preprocessing-recipes)
- [Architecture and compatibility](docs/ARCHITECTURE.md)
- [CLI reference](docs/CLI.md)
- [Convert a legacy JSON project](docs/CLI.md#convert-a-legacy-definition)
- [TypeScript SDK](docs/SDK.md)
- [OpenCut Agent Skill](skills/video-editor/SKILL.md)

## License

OpenCut is available under the [MIT License](LICENSE). The bundled fonts
retain their own SIL Open Font License notices for
[Noto Sans SC](packages/media/fonts/OFL.txt) and
[Noto Emoji](packages/media/fonts/OFL-NotoEmoji.txt). See
[Third-party notices](THIRD_PARTY_NOTICES) for the bundled Anime.js license.
