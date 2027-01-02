<div align="center">

<img src="apps/preview-web/opencut-icon.png" width="96" height="96" alt="OpenCut icon" />

# OpenCut

[Website](https://dante-teo.github.io/opencut/) · [简体中文](docs/README.zh-CN.md) · [Quick start](#quick-start) · [Examples](#examples) · [CLI reference](docs/CLI.md)

**Edit video in TypeScript. See the cut change as you save.**

</div>

OpenCut is an open-source video editing CLI for coding agents. Cut footage, mix
audio, add captions, and build motion graphics in a [channel project](docs/PROJECTS.md) you can
review in Git. Edit it yourself or work with a coding agent, then preview the
timeline in your browser and export an MP4 from the terminal.

![Color-coded clips fly into the Programmer Evolution timeline in OpenCut Live Preview.](docs/media/programmer-evolution.webp)

_Follow **Programmer Evolution** from a 60-clip rough cut to 128 clips across 16 tracks. Watch the music change length, a voice line split and rejoin, and an impact land on a new beat as the scene takes shape. Group additions are sped up. Individual edits play at normal speed._

For 3D shots, [render in ASD3D and import the result](docs/GRAPHICS.md#migrate-3d-projects).

## Motion graphics made with OpenCut

| [Bloom](examples/motion/studies/Garden.tsx)                                                         | [Kinetic studies](examples/motion/studies/studies.tsx)                                                                          |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| ![A button press fills a meter and grows a smiling pink flower.](examples/motion/studies/bloom.gif) | ![Letters echo into place, a fan of cards forms a grid, and a dot bursts into a ring of sparks.](docs/media/motion-studies.gif) |

Both animations are built from TypeScript and SVG. Open the source above or
browse the [motion recipes](docs/RECIPES.md) to reuse a spring, a text reveal
or a burst of sparks in your own video. [Run the examples locally](examples/motion/README.md#render-the-readme-animations).

## Quick start

### Ask an agent to set it up

Paste this into Codex or another coding agent that can run commands on your computer.

```text
Please set up OpenCut for me using https://github.com/dante-teo/opencut.
Follow the setup guide for my computer and verify that OpenCut works.
Create my first channel with `opencut project init Channel`. Run `opencut skills show`
to read and use the bundled `video-editor` skill.
Show me the starter episode in Live Preview or export a sample MP4
I can open. Tell me where my project is in plain language.
```

### Set it up yourself

Install on an Apple Silicon Mac running macOS 15 or later. The bundled
opening card needs no source footage.

```sh
brew install dante-teo/tap/opencut
opencut project init Channel
cd Channel
opencut project graph .
opencut preview sequences/episode.sequence.ts --watch --ui
```

Change the title in `shots/title.shot.ts` and save. Live Preview updates the
browser player and timeline. Press Ctrl+C to stop the preview, or keep it
running and export from a second terminal in the same directory.

Start watching as soon as the opening is ready. Live Preview prepares the
rest of the cut even while paused. Green sections on the ruler are ready
to replay. [Red sections](docs/REVIEW.md#diagnose-a-failed-preview) failed to render.
After a save, OpenCut reuses unchanged sections and prepares
the affected ones. Once the complete video is ready, you can seek and
loop through it in the same player. Check the [version in the header](docs/CLI.md#reading-timeline-changes)
to see which save your tab is showing.

Add [`--review`](docs/CLI.md#playback-quality-and-buffering) if you want
Play to stay disabled until the full video is ready. In default mode,
rendered sections can persist across restarts. Set
`OPENCUT_LIVE_DISK_BYTES=0` before launch to disable the
[local cache](docs/CLI.md#preview-cache-storage).

```sh
opencut validate shots/title.shot.ts
opencut preview frame shots/title.shot.ts --frame 24 --output review.png
opencut render sequences/episode.sequence.ts --profile youtube --output deliveries/episode.mp4
```

For the next episode, add another file under `sequences/` and import the
shots you want to reuse. The [channel example](examples/channel) shares a
signoff between an episode and a trailer. See the [project guide](docs/PROJECTS.md)
for importing media, finding affected edits and managing disk space.

For the bundled SDK, optional React graphics browser, and local model setup,
see the [installation guide](docs/INSTALL.md). For low-resolution video,
[set a target size on the source clip](docs/VIDEO_DEFINITIONS.md#ai-enhancement).
OpenCut can use [SwiftVR](docs/INSTALL.md#swiftvr) locally on Apple Silicon.

## What an edit looks like

Save this as `hello.sequence.ts` inside the channel directory. At 24 fps, 48 frames make a two-second title card.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 24,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      clips: [
        {
          at: 0,
          duration: 48,
          text: { content: 'Hello, OpenCut', fontSize: 96 },
        },
      ],
    },
  ],
});
```

Run `opencut preview hello.sequence.ts --watch --ui` to see it. The same definition
can add timed footage, audio fades, subtitles, transitions, and keyframes.
The CLI and SDK use the same timeline evaluator and renderer.
[How Metal composition works and what it speeds up](docs/RENDERING.md)
[Video-as-Code reference](docs/VIDEO_DEFINITIONS.md) · [TypeScript SDK](docs/SDK.md)

## What you can do with it

- **See exactly what changed.** Scrub the browser timeline with filmstrips and
  waveforms. Splits, trims, and clips moving after a cut animate on save.
  Loop a reaction with **I**, **O** and **L**, or pin a paused
  frame with **P** and compare it after a save with **B**.
  [Live Preview](docs/CLI.md#live-preview) · [Record an editing walkthrough](docs/CLI.md#record-a-live-preview-walkthrough)
- **Build motion graphics into the edit.** Layer React or SVG over footage and
  drive animations with keyframes or Anime.js.
  [Graphics guide](docs/GRAPHICS.md#animejs-motion-graphics)
- **Generate frames with Python.** Use your own tracking data or pixel effects,
  preview a short range, then export without encoding an intermediate video.
  [External frame renderers](docs/GRAPHICS.md#external-frame-renderers)
- **Shape the sound without changing the recordings.** Reorder effects on a clip
  or a group of tracks, then check loudness, peaks and the frequency spectrum
  with `opencut mix inspect edit.sequence.ts --json`.
  [Audio effects](docs/AUDIO_MIX.md#effect-chains) · [Compare mixes](docs/AUDIO_MIX.md#measure-and-revise)
- **Render a whole set of deliverables.** Parameterize a definition and batch
  render landscape, portrait, and square videos from the same source.
  [Batch rendering](docs/CLI.md#batch-rendering) · [Export progress](docs/CLI.md#whole-export-estimates)
- **Resume a long export.** [Plan disk use and reuse completed picture ranges](docs/EXPORT.md#plan-and-resume-a-long-export)
  with the same timeline and cache directory. After an edit,
  [compare plans](docs/CLI.md#reuse-picture-between-exports) to see which ranges need rebuilding.
- **Compare two exports.** View them side by side, loop a cut and switch
  between mixes without losing your place.
  [Compare versions and mixes offline](docs/REVIEW.md#compare-versions-and-mixes-offline)
- **Review the frames that matter.** Export a specific frame or build a contact
  sheet around cuts and captions. Mix dialogue and music, then deliver an MP4
  and an SRT.
  [Contact sheets](docs/CLI.md#frame-targeted-contact-sheets) · [Dialogue mix](docs/AUDIO_MIX.md) · [Export guide](docs/EXPORT.md) · [Delivery audit](docs/CLI.md#delivery-audit)

## Edit with a coding agent

Run `opencut skills show` to read the skill on demand. For automatic discovery,
run `opencut skills install` in your project folder. The skill lives at
`.agents/skills/video-editor` inside that folder.

For a few takes of the same scene, try asking your agent to “keep the
corrected date, cut the false start, and show the demo while the speaker
finishes the sentence. Check that the captions still match the new cut.”

With [word timings](docs/CLI.md#compare-takes), the agent can turn a quote
into a clip and matching captions. For a shot without dialogue, it can
[inspect a short window](docs/CLI.md#inspect-a-short-source-or-export-window)
of picture and sound without transcribing anything.

[First-cut guide](docs/EDITING.md) · [Review the export](docs/REVIEW.md) · [Reproduce the editing evaluation](docs/AGENT_EDITING_EVALUATION.md#reproduce)

[Live Preview](docs/CLI.md#live-preview) is read-only and follows your system’s
light or dark theme. Drag the orange handle on the ruler to seek. Click a clip
with a stable ID to select it, even where the playhead crosses it. With the
timeline focused, use **Left** or **Right** to step one frame at a time.

Click **Copy context** and paste the result into your agent chat with a request
such as “Keep this title on screen for another half second.” The agent edits
the `.sequence.ts` file and the browser updates on save.

[Agent skill installation guide](docs/INSTALL.md#install-the-agent-skill-in-a-project)

## Examples

- [Agent-assisted short](https://dante-teo.github.io/opencut/agent-edit/) trims synthetic footage, preserves speech, adds captions, and exports a vertical MP4.
- [Opening card](examples/video/opening-card.sequence.ts) pairs an animated title with a Chinese subtitle and needs no source footage.
- [Showcase](examples/video/showcase.sequence.ts) brings footage, audio, and captions together with the repository’s synthetic media. Follow the [showcase setup](docs/VIDEO_DEFINITIONS.md#run-the-example).
- [Coffee demo](examples/video/coffee.sequence.ts) shows how a caption, cutaway, label, sound effect and fade follow the word “pour” after a retake. [Compare both versions](docs/SDK.md#semantic-timing) · [Design and source comparison](docs/SEMANTIC_AUTHORING.md)
- [Batch shorts](examples/video/short-batch.sequence.ts) generates multiple aspect ratios from one edit using a [variant manifest](examples/video/short-batch.variants.json).
- [Image sequence upscaling](docs/CLI.md#upscale-an-image-sequence) doubles the width and height of numbered JPEG or PNG frames before compositing. On supported Macs, you can resume interrupted jobs.
- [External animation](examples/external-animation/README.md) uses one shot list for review and delivery, replaces a single shot and checks frame order and audio sync.
- [Motion gallery](examples/motion/README.md) includes parameterized compositions and examples using Lottie.

## Build from source

Install Node.js 24.12+ within the 24.x series, pnpm 11.20.0, and Rust and
Cargo 1.85+. For `pnpm lint`, install Python 3.10 or newer and ensure
`python3` is on your PATH. On macOS, install Xcode or Apple’s Command Line Tools for Xcode
for native helpers. VideoToolbox AI workers require the macOS 26 SDK.
Install FFmpeg and ffprobe for rendered previews and video export.

```sh
pnpm install
pnpm build
pnpm cli --help
```

For routine development, run `pnpm test` after `pnpm install`. It checks
the source without building the CLI or requiring FFmpeg, a browser or
Docker. See [Running tests](docs/INSTALL.md#running-tests) for focused
checks and media tests.

[Source quick start](docs/README.md) · [CI and release checks](docs/INSTALL.md#ci-and-release-checks) · [Agent context audit and replay](audits/agent-context/RESULTS.md) · [Media preprocessing](docs/VIDEO_DEFINITIONS.md#media-preprocessing-recipes) · [Channel projects and retention](docs/PROJECTS.md)

## Support OpenCut

If OpenCut fits the way you want to make video, give it a star on GitHub
or share a video you made with it. [OpenCut on GitHub](https://github.com/dante-teo/opencut)

## License

[MIT](LICENSE). The bundled [Noto Sans SC](packages/media/fonts/OFL.txt)
and [Noto Emoji](packages/media/fonts/OFL-NotoEmoji.txt) fonts retain their SIL Open
Font Licenses. See the [third-party notices](THIRD_PARTY_NOTICES) for Anime.js.
