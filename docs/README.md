# OpenCut quick start

OpenCut organizes TypeScript shots and sequences in [channel projects](PROJECTS.md). See [Install OpenCut](INSTALL.md)
for packaged installations. For source work, install Node.js 24.12+ within
the 24.x series, pnpm 11.20.0, Rust and Cargo 1.85+. To check the code,
run `pnpm install` and `pnpm test`. See [Running tests](INSTALL.md#running-tests)
for focused checks.

For the rendering examples below, also install FFmpeg and ffprobe.
On macOS, install Apple’s Command Line Tools for Xcode or Xcode itself to
build the native RSS helper. The VideoToolbox AI workers require the
macOS 26 SDK. From a checkout, run:

```sh
pnpm install
pnpm build:packages
pnpm --filter @opencut/cli build
node apps/cli/dist/index.js --help
```

Generate the synthetic media with `pnpm fixtures:generate` to run the
[showcase](VIDEO_DEFINITIONS.md#run-the-example). From the repository root:

```sh
node apps/cli/dist/index.js validate examples/video/showcase.sequence.ts
node apps/cli/dist/index.js render examples/video/showcase.sequence.ts --output showcase.mp4
```

Use the [parameterized short-video example](VIDEO_DEFINITIONS.md#reusable-functions-and-parameters)
to render landscape, portrait, and square variants from the same TypeScript
definition. The example uses the synthetic media from the previous step.

```sh
node apps/cli/dist/index.js batch examples/video/short-batch.sequence.ts \
  --variants examples/video/short-batch.variants.json --output-dir ./outputs --json
```

Run `node apps/cli/dist/index.js preview examples/video/showcase.sequence.ts --watch --ui`
to open the [browser player and timeline](CLI.md#live-preview) as you edit.
Playback can start with the opening section. OpenCut continues preparing
the full timeline while paused and reuses unchanged sections after edits.
Add [`--review`](CLI.md#playback-quality-and-buffering) to wait for the
complete video before enabling Play.

Use [frame, clip and contact-sheet previews](VIDEO_DEFINITIONS.md#inspect-preview-and-render)
to review specific points in the edit.

- [Choose takes and assemble a first cut](EDITING.md)
- [Inspect a short interval](CLI.md#inspect-a-short-source-or-export-window) and [review the rendered cut](REVIEW.md)
- [Definition format and examples](VIDEO_DEFINITIONS.md)
- [Upscale numbered JPEG or PNG frames](CLI.md#upscale-an-image-sequence) and [resume a sequence](CLI.md#resume-or-rebuild-a-sequence)
- [Set up SwiftVR](INSTALL.md#swiftvr) and [upscale a source clip](VIDEO_DEFINITIONS.md#ai-enhancement)
- [Plan the motion](MOTION.md), [adapt a recipe](RECIPES.md) or [render the README animations](../examples/motion/README.md#render-the-readme-animations)
- [React and SVG graphics](GRAPHICS.md), [TypeScript frame providers](GRAPHICS.md#typescript-frame-providers) and [external renderers such as Python](GRAPHICS.md#external-frame-renderers)
- [Cut an external animation by shot](../examples/external-animation/README.md) and [check source resolution before delivery](CLI.md#video-resolution-and-enlargement)
- [CLI commands](CLI.md)
- [Compare revisions and trace a delivered shot](CLI.md#review-a-revision)
- [Reuse verified video packets for a picture revision](CLI.md#local-picture-revisions)
- [Transcribe media and align corrected captions](CLI.md#local-transcription-and-corrected-timing)
- [Build recovery and portable projects](CLI.md#build-recovery)
- [TypeScript SDK](SDK.md)
- [Time captions, cutaways and sound effects to a spoken phrase or source event](SDK.md#semantic-timing)
- [Place reusable sequences](SDK.md#place-a-reusable-sequence) and [change speed over time](SDK.md#source-time-maps-and-ramps)
- [Build an audio effect chain](AUDIO_MIX.md#effect-chains) and [compare the sound before and after](AUDIO_MIX.md#measure-and-revise)
- [Apply effects to a group of tracks](AUDIO_MIX.md#shared-track-effects)
- [Merge two edits of a definition](CLI.md#merge-timeline-definitions)
- [Match source dimensions and bitrate](CLI.md#match-source-video) and [inspect enlargement](CLI.md#video-resolution-and-enlargement)
- [Copy an approved AAC mix](CLI.md#copy-an-approved-audio-mix) and [verify a delivery against an approved preview](CLI.md#post-export-verification)
- [cutscene comparison and reproducible delivery benchmarks](COMPETITIVE.md)
- [Diffusion Studio source comparison and benchmarks](DIFFUSION_STUDIO.md)
- [Plan and resume a long export](EXPORT.md#plan-and-resume-a-long-export) and [diagnose a failed preview](REVIEW.md#diagnose-a-failed-preview)
- [Export and rendering limits](EXPORT.md)
- [Professional Dialogue Mix](AUDIO_MIX.md)
