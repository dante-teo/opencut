# OpenCut architecture

## Module boundaries

1. [CLI](../apps/cli/src) parses commands, resolves project paths and presents progress, JSON and errors. Trusted definitions execute as code. [SDK](../packages/sdk/src) exposes the authoring API. [Shared](../packages/shared/src) holds common types and sampling math.
2. [Core](../packages/core/src) validates definitions, resolves timing and plans ranges and dependencies. Keep frame rates rational and intervals half-open. [Graphics](../packages/graphics/src) evaluates graphics recipes and supplies frames.
3. [Media](../packages/media/src) probes inputs, executes render plans and coordinates FFmpeg, CPU kernels and optional workers. [Native crates](../native) implement the media engine, clock, kernel bindings, source watching, process memory, skill installation and local preview.
4. [Preview web](../apps/preview-web) displays the current revision served by [Live Preview](../native/live-preview). Keep the viewer read-only. Cancel superseded work and verify identities before sharing cached frames across revisions.

See [timing decisions](adrs/0001-semantic-timing.md), [picture fallback](adrs/0002-picture-backends.md) and [delivery encoder selection](adrs/0003-delivery-encoder.md). The CLI exposes selected second-level sections of the canonical guides through [the reference map](../apps/cli/src/skill-references.json). Keep section titles unique and update the map when renaming them.

[TypeScript SDK](#typescript-sdk) · [Picture rendering on Apple Silicon](#picture-rendering-on-apple-silicon) · [Export local separation checkpoints](#export-local-separation-checkpoints) · [Running tests](#running-tests) · [Synthetic test media](#synthetic-test-media) · [Editing acceptance](#editing-acceptance) · [Performance benchmarks](#performance-benchmarks) · [Release builds](#release-builds)

## TypeScript SDK

Start with the [channel project guide](PRODUCT.md#a-channel-in-one-opencut-project). Target paths below refer to files inside a project with an `opencut.json` manifest.

A `.shot.ts` or `.sequence.ts` target can import `@opencut/sdk` directly when run by
OpenCut. For editor type checking or to run the examples below directly with
Node, [link the Homebrew SDK into your project](../README.md#use-the-bundled-sdk-from-a-node-project).
Use Node 24.12 or later within the 24.x series. Media execution uses the
bundled media engine and FFmpeg and ffprobe on `PATH`. Use the CLI's
[installation check](PRODUCT.md#check-the-installation) to verify that
environment.

```ts
import { compileVideo, previewVideo, renderCompiledVideo } from '@opencut/sdk';

const video = await compileVideo('edit.sequence.ts');
const preview = previewVideo(video);
await preview.frame(30, 'review.png');
await renderCompiledVideo(video, 'delivery.mp4', {
  quality: 'maximum',
  encoder: 'auto',
  onProgress: ({
    stage,
    exportElapsedSeconds,
    idleSeconds,
    indeterminate,
    percent,
  }) => {
    console.error({
      stage,
      exportElapsedSeconds,
      idleSeconds,
      ...(indeterminate ? {} : { percent }),
    });
  },
});
```

Use `renderVideo(file, output, options)` to compile and render in one call.
A compiled render checks source identities before decoding or reusing
picture. It copies media on first decode. If a source has changed, compile
the definition again.
Pass an `AbortSignal` to cancel a foreground render.

Use `stage` to display the current work and the stage percentage when
`indeterminate` is absent. `exportElapsedSeconds` measures the full render
and `idleSeconds` measures time since the last stage change or frame advance.
Quiet stages send `heartbeat: true` updates. Graphic capture can report a
separate sequence for each `clipId`. Direct exports can compose and encode
together. The `ready` stage follows publication. Await the render promise
to use the published path and metadata.

Use `findSourceChange(error)` to read the underlying `SourceChangedError`
if compilation, preview or export encounters a changing input, including a
React graphic import. Its `change` details include the path, stage,
identities, and content comparison when available. For a retry after a
metadata-only touch, compile again and create a fresh preview or render.
See [source change recovery](PRODUCT.md#source-changes-during-a-command).

Set `encoder` to `'auto'`, `'software'` or `'videotoolbox'`. The render
result reports the selected encoder and its effective settings. OpenCut
defaults to `auto` and includes `encoder.fallbackReason` when `auto`
selects software after a hardware probe failure. Checkpointed renders
include `outputFingerprint` with the published MP4's byte count and SHA-256.
See [encoder selection](PRODUCT.md#encoder-selection-and-render-progress).

### Verify audio deliveries

Pass the authorized host's parsed candidate record separately from the [verification request](DESIGNS.md#audio-verification). The SDK accepts the same request JSON as the CLI. Keep the definition and parameters fixed across inspection, rendering and verification.

```ts
import { runAudioOperation, type AudioOperationOptions } from '@opencut/sdk';

async function verifyAudio(
  factoryCandidate: NonNullable<AudioOperationOptions['factoryCandidate']>,
  request: unknown,
  signal: AbortSignal,
) {
  const capabilities = await runAudioOperation('capabilities', {
    factoryCandidate,
  });
  if (
    capabilities.status !== 'complete' ||
    capabilities.candidateSha256 !== factoryCandidate.candidateSha256
  ) {
    throw new Error('Hold for the current factory identity.');
  }
  const report = await runAudioOperation('verify', {
    definition: 'edit.sequence.ts',
    factoryCandidate,
    request,
    signal,
  });
  if (report.status !== 'complete' || report.verified !== true) {
    throw new Error(JSON.stringify(report.diagnostics));
  }
  return report;
}
```

Retain the report with the corresponding host receipt. `releaseApproved` remains false. Cancellation or unavailable evidence cannot establish a passing result.

### Build narration and captions together

Use `AudioEffect[]` from `@opencut/sdk` for [clip and bus chains](DESIGNS.md#effect-chains). Call `await inspectVideoMix(await compileVideo(file))` to meter decoded delivery audio. Use `analyzeVideoMix` for generated dialogue and music automation when Professional Dialogue Mix is enabled.

Use `buildNarration` inside a definition to create assets, audio clips, and
subtitle cues from the same segments.

```ts
import { buildNarration, defineVideo } from '@opencut/sdk';

const narration = buildNarration([
  {
    id: 'welcome',
    audio: 'voice/welcome.wav',
    at: { numerator: 1, denominator: 1 },
    duration: { numerator: 3, denominator: 2 },
    transcript: 'Welcome back.',
    timings: [
      {
        from: 0,
        to: 7,
        start: { numerator: 0, denominator: 1 },
        end: { numerator: 3, denominator: 4 },
      },
    ],
  },
]);

export default defineVideo({
  canvas: { width: 1080, height: 1440, frameRate: 60, durationFrames: 240 },
  assets: narration.assets,
  tracks: [
    {
      id: 'voiceover',
      type: 'audio',
      audioRole: 'dialogue',
      clips: narration.clips,
    },
  ],
  subtitles: { style: { fontSize: 58 }, cues: narration.cues },
});
```

Times are exact rational seconds. `at` is absolute on the timeline.
`duration` is the part of the recording to use, starting at the file's
beginning. The subtitle cue uses this same interval. Compilation checks
the recording's available duration. Optional `timings` use times relative
to the start of the segment and half-open UTF-16 offsets `[from, to)`
into the transcript. Supply one range for a character, a word, or a short
phrase. Ranges and times must be ordered, nonoverlapping, and within the
transcript and segment, respectively. Each segment produces one cue and can
include up to 128 timing ranges.

To replace a line, keep its `id` and `at`, then update the audio path,
duration, transcript and timings together. IDs in the returned assets,
clips and cues derive from the segment ID. Other segment placements remain
as authored. Give the containing audio track an explicit ID to keep its
identity across edits. Supply unique segment IDs across the definition.

An editable transcription sidecar can also supply timing to `buildNarration`.
Pass the same audio used for alignment and the timeline start of the selected
source interval. Each resulting clip refers to its timed window in that
recording. For a separate subtitle track over existing audio, use
`transcriptCues(aligned, at)` with the same timeline start. Omitting `at`
keeps the source timestamps.

```ts
import { readFile } from 'node:fs/promises';
import { buildNarration, transcriptNarrationSegments } from '@opencut/sdk';

const aligned = JSON.parse(
  await readFile(new URL('./aligned.json', import.meta.url), 'utf8'),
);
const narration = buildNarration(
  transcriptNarrationSegments(aligned, 'voice.wav', {
    numerator: 5,
    denominator: 1,
  }),
);
```

### Preview and revise exports

To render an exact set of definition frames, pass `frames` to
`previewVideo(video).contactSheet()`.

```ts
const sheet = await preview.contactSheet(
  { startFrame: 29, endFrame: 32 },
  'frames.png',
  { frames: [29, 30, 31] },
);
console.log(sheet.samples);
```

Use the [CLI contact-sheet command](PRODUCT.md#frame-targeted-contact-sheets) to
sample a finished MP4 and write a JSON sidecar.

For a quick motion and dialogue check, render a short clip at preview size.

```ts
await preview.clip({ startFrame: 560, endFrame: 760 }, 'dialogue.mp4', {
  maxDimension: 960,
  quick: true,
});
```

For an authored-size picture check, pass `pictureCacheDirectory` and the
export's `quality` to `preview.clip()` in place of `quick`. The MP4 uses
the requested preview dimensions. Its `pictureRanges` can include backing
cache ranges that extend beyond the selected frames.

Pass the same `pictureCacheDirectory` to `renderVideo` or
`renderCompiledVideo` on the initial export and revisions. The result
includes `pictureRanges` with zero-based project frames in `startFrame`
and `endFrame` (exclusive) and a `status` of `reused` or `rendered`.
With a picture cache, request one to four `pictureWorkers` to composite
independent ranges in parallel. OpenCut caps the active count to fit the
host's native memory and CPU resources.
See [picture cache behavior and storage](PRODUCT.md#reuse-picture-between-exports).

For an audio-only revision, set `pictureVersion: 'save'` on the initial
render and keep its `pictureVersion.id`. Pass that ID as `pictureVersion`
on the next render with the same cache directory and video settings. A
successful reuse reports `pictureVersion.status: 'reused'` and copies the
encoded video packets. Use `'save'` again after changing the picture or its
video export settings, including audio inputs used by graphics. For mixed-source
graphics with Professional Dialogue Mix enabled, this includes changes to
`audioChannels`, `audioSampleRate`, or `audioBitrateKbps`.

Final renders default to `quality`. Preview frames, clips, contact sheets
and watches default to `fast`. Pass `quality: 'fast' | 'quality' | 'maximum'`
to set the profile. You can choose the same profile when calling
`compileVideo` to prepare its derived media in advance. If a compiled
revision needs a different inherited recipe setting, OpenCut reprocesses
the captured definition with the new profile and checks that its inputs
still match the compiled revision. For a checkpointed build, inspect the
new receipts with the render's quality profile and subtitle options.

`watchVideo(path, { onStatus })` manages a temporary playback file, retains
the last good revision on failure, and must be closed when finished. Use
`withCurrent(generation, callback)` on the watcher to keep that revision’s
media available during a render. The callback must finish before the watcher
can close. Changing the render quality inside that callback uses the
selected revision's pinned inputs, including sources needed by AI recipes.

For a definition with music candidates, call
`watcher.selectMusic({ candidate: 'soft-bed', matchLoudness: true })` to
request a new playback revision. Supply either field to change it
independently. If an edit removes the auditioned candidate, the watcher
falls back to the definition's selection. Use the revision's
`dialogueMixRevision` as the reset key for an editable mix draft. It stays
stable during music auditions. The `sourceRevision` also reflects the
active music selection.

The SDK also exposes `probeMedia`, `extractFrame`, `OnlineMediaLibrary`,
`separateDialogue`, and subtitle parsing and file tools.

`extractFrame(file, seconds, output, signal?)`,
`OnlineMediaLibrary.search(query, signal?)`, and
`OnlineMediaLibrary.download(id, directory, signal?)` accept optional
cancellation signals. Frame extraction requires a destination that supports
hard links to publish the completed PNG atomically.

`planVideoRender` and `renderVideo` use the project’s `.opencut/cache` for
recipes and build receipts by default. If you set `processing.cacheDirectory`,
use the same value in both calls so storage estimates and reuse refer to
the same files. Set `OPENCUT_SCRATCH_DIR` to change the scratch filesystem.

### Work with a channel

Run project management code in an agent script outside the authored shots.
This example reads a channel graph, plans a profiled delivery and lists
eligible housekeeping actions. Run it from a newly initialized channel.

```ts
import {
  housekeeping,
  inspectProjectGraph,
  planVideoRender,
  withDeliveryProfile,
} from '@opencut/sdk';

const target = 'sequences/episode.sequence.ts';
const graph = await inspectProjectGraph('.');
console.log(graph.nodes.find((node) => node.file === target)?.inputs);

const plan = await withDeliveryProfile('youtube', () =>
  planVideoRender(target, 'deliveries/episode.mp4'),
);
console.log(plan.storage.filesystems);

const review = await housekeeping('.');
console.log(review.blockers, review.actions, review.estimatedBytes);
```

| SDK call                                            | Effect                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `initializeProject(directory)`                      | Creates a new project synchronously and returns its `root` and starter `target`.                                    |
| `await importAsset(root, 'intro', 'video', source)` | Verifies a managed copy and creates `assets/intro.json`.                                                            |
| `sequence(title, intro)`                            | Combines authored shots in order. See [shot composition](PRODUCT.md#author-once).                                   |
| `await housekeeping(root, actionId)`                | Revalidates one approved action and returns `savedBytes` and, for archival, `archiveId`.                            |
| `await housekeepingCacheBatch(root, actionIds)`     | Revalidates reviewed cache and artifact actions under one project lock and reports applied entries and any failure. |
| `await restoreArchive(root, archiveId)`             | Checks the catalog and rebuild inputs before restoring the source.                                                  |

The project graph compiles supported graphics to collect local files and runtime fingerprints. Runtime-dependent targets hold their managed sources because archive receipts do not preserve external runtimes. Untraceable renderers or unresolved inputs block cleanup.

Graph inspection and planning run trusted project code. Show the dry run
to the user and obtain approval for the specific action before passing its
ID to `housekeeping`. Recompute the plan after every change. See
[retention and recovery](PRODUCT.md#retention-and-recovery).

### Merge two source revisions

Use `mergeVideoSource` in a Node script to preview a three-way merge.
Git must be installed. The local file includes uncommitted changes.

```ts
import { mergeVideoSource } from '@opencut/sdk';

const result = await mergeVideoSource('cut.sequence.ts', {
  base: 'base.sequence.ts',
  incoming: 'peer.sequence.ts',
});
if (result.conflicts) process.exitCode = 1;
process.stdout.write(result.text);
```

For a fetched branch, replace the second argument with
`{ branch: 'origin/peer' }`. The result includes SHA-256 hashes in
`inputs.local`, `inputs.base` and `inputs.incoming`. Conflicts return
text with local, base and incoming markers. Invalid inputs or syntax
errors in a clean merge reject the promise. The helper neither evaluates
the definition nor writes the result to your project. Review the code
before compiling. See [CLI merge options and limits](PRODUCT.md#merge-timeline-definitions).

### React and SVG graphics

Use `describeMotionGraphics(video)` to list Anime.js assets, exposed
parameters and clip ranges. A clip's optional `splitLimits.earliest` and
`splitLimits.latest` are inclusive project frames set by its transitions.
A split point also needs to sit inside the clip.

`editMotionDefinition(video, edit, newId)` returns a resolved definition.
For an import, pass `{ path, name }` as its fourth argument and make the
path relative to the definition. `saveMotionDefinition(video, output, edit)`
validates the revision and writes a new file beside the source. Its options
accept `component` for the TSX or JSX import path and `signal` to cancel a
pending save. See [the edit operations](PRODUCT.md#react-and-svg-graphics).

`VideoDefinition` accepts `GraphicAssetDefinition` on video tracks. Declare
React props at the asset and override them at the placement. The SDK exports
`GraphicAssetDefinition` and `GraphicProps` for typed helpers. `compileVideo`,
`previewVideo`, `renderCompiledVideo` and `watchVideo` share the compiled
graphic sources. `packageVideo` rejects external renderers. See the
[graphics runtime and authoring API](DESIGNS.md#graphics).

### Media recipes

```ts
import { inspectVideoRecipes, renderVideo } from '@opencut/sdk';

const { recipes } = await inspectVideoRecipes('edit.sequence.ts');
console.log(recipes);

await renderVideo('edit.sequence.ts', 'delivery.mp4', {
  signal: AbortSignal.timeout(60_000),
  processing: {
    cacheDirectory: './recipe-cache',
    concurrency: 2,
    onProgress: ({ assetId, step, status, seconds }) => {
      console.error(assetId, step, status, seconds);
    },
  },
});
```

`inspectVideoRecipes` validates recipes and probes their sources without
creating cache entries. Its `steps` give the ordered parameters, output
format, and estimated media metadata. `compileVideo`, `renderVideo`, and
`watchVideo` accept `processing` settings. They use the same cache and limits
as the CLI. A compiled video exposes `recipes` and binds its render plan to
the measured processed media. In inspection, `videoStartSeconds` and
`audioStartSeconds` are offsets from that step’s output container start.
`audioDurationSeconds` is the audio end on that clock, including any delay
before the audio stream starts.

The `onProgress` callback receives the asset ID, zero-based step index,
cache key, output `format`, and a `status` of `started`, `processing`, `completed`, or
`cache-hit`. `seconds` is the output media time reported during processing.
Render and recipe progress listeners run synchronously. A listener exception
before publication fails the operation after its workers stop, with the
exception available as the error cause. Published renders stay successful if
a `ready` listener throws. OpenCut reports that exception as a warning.

Pass an AbortSignal to `compileVideo` or `renderVideo` to cancel authoring and
preprocessing. OpenCut evaluates each authored file and its local imports in a
fresh worker and stops the worker on completion, cancellation, or a ten-minute
authoring timeout. Authoring logs go to stderr so CLI stdout can carry JSON.
Use trusted definitions because authoring code has normal Node filesystem and
network access.

`VideoProcessingOptions` accepts `maxTemporaryBytes`, `maxNativeBytes`,
`maxBufferedFrames`, `maxPixels`, and `timeoutMs`. See the
[processing limits](PRODUCT.md#media-recipes) for defaults and scope.

#### Beauty controls

Import `beauty` from `@opencut/sdk` and spread its result into a tracked
beauty effect. For example, `beauty({ skinSmooth: 35, texturePreserve: 85 })`
returns `{ parameters: { skinSmooth: 0.35 }, skinOptions: { texturePreserve: 0.85 } }`.
Keyframes take normalized parameter values. Skin options stay fixed for
the effect. See [percentage controls](DESIGNS.md#percentage-controls) for
the ranges and [target selection](DESIGNS.md#analyze-and-bind-a-target)
for the required analysis and track IDs.

### 4K60 delivery variants

Store delivery settings once in `profiles/youtube.json` and use `--profile youtube` with preview or render. Use timeline clip IDs in `interpolateShots` and asset IDs in `nativeSources`.

```json
{
  "longEdge": 3840,
  "frameRate": 60,
  "interpolateShots": ["intro", "reveal"],
  "nativeSources": ["camera-60fps"]
}
```

The SDK applies the same profile through `withDeliveryProfile('youtube', () => compileVideo('approved.sequence.ts'))`. Internally, `createDelivery` transforms the resolved composition.

The helper builds a 3840 × 2160 or 2160 × 3840 composition at 60 fps from a
canvas rate that divides 60. It preserves timeline positions, subtitle cues,
audio fades, and canvas-relative placement. Each selected shot gets a separate
source trim and interpolation recipe. Trims use the picture clock, including
when audio starts first, and keep the source frame covering the in-point.
For a dissolve, the trim includes the source footage needed on either side
of the cut. Unselected footage uses the existing media and holds lower-rate frames as
needed. Use the [interpolation prerequisites](DESIGNS.md#ai-interpolation)
for freshly selected shots.

Inspect its composition,
delivery specs, per-shot cadence and source handles before rendering it.

```sh
opencut render plan approved.sequence.ts --profile youtube --output master.mp4 --source-samples --json
opencut render approved.sequence.ts --profile youtube --output master.mp4
```

Inspect `recipes[].pictureTrim` in the plan for the retained frame window.
At the start of an edited MP4, OpenCut decodes through preroll before trimming
on the picture clock. If it cannot find a frame at the in-point, the plan
prints the affected clip, source, requested range and first displayed
timestamp, along with the next action.

The CLI writes `master.mp4.render.json` beside the MP4. Pass it to
[export verification](PRODUCT.md#post-export-verification) to sample both sides
of timeline cuts when comparing the master with the approved preview.

Graphics components should lay out against the supplied canvas and use time
for motion. Motion-blurred graphics retain their original surface
dimensions to fit their backend limits. Visual group `blur` and `backdropBlur`
scale with the canvas, so 40 px on a 1080 × 1920 canvas becomes 80 px on a
2160 × 3840 canvas. If a scaled blur exceeds the renderer's 1024 px limit,
the error gives the group, the requested value and the maximum source value.
Use a smaller blur in the definition passed to the helper or pre-render the
effect into the picture.

The helper rejects odd cross-dissolves
when their before/after split cannot be preserved on the delivery grid.
Asset-specific beauty recipes can include their own authored interpolation.
For parameterized definitions, apply the helper to the definition returned
by the parameterized compose function.

### Layout checks and render planning

`inspectVideoLayout(video, { burnSubtitles, signal })` checks a compiled
video's declared layout assertions. It returns `ok` and the individual
`checks`, including advisory failures. Set `burnSubtitles: false` to
check the layout that would be rendered with subtitles disabled.
`renderVideo` and `renderCompiledVideo` enforce required assertions
before encoding.

`inspectVideoSourceCoverage(video, { outputFrameRate, signal })` checks the
`requireFullPicture` declarations on a compiled video. It returns `undefined`
when the definition has no assertions. Render results include the check as
`sourceCoverage`. Incomplete coverage throws `SourceCoverageError` before
encoding and includes the same report on the error. With
`requireFullPicture: 'strict'` the same applies to unverified mappings.
Read `sourceCoverage.ok` to see whether the configured policy allows the
render. Read `sourceCoverage.fullyVerified` to see whether every asserted
asset has complete coverage in the plan.

`planVideoRender(definition, output, options)` accepts the intended
render settings and returns the recipe and picture cache decisions,
scratch-space estimates and available bytes without writing the render
or cache. Pass `sourceSamples: true` to include decoded source samples at
the ends of shots and transition layers, or `sourceSamples: [42, 43]` to
trace specific delivery frames. Supply 1–128 zero-based positions.
`sourceSampleRequest.frames` preserves order and duplicates. Each shot's
`cutSamples.frames` and each transition layer's samples are sorted and
deduplicated. Inspect `sourceSampleRequest.withoutVideoLayer` for positions
outside sampled video layers. A `pending-recipe` sample still needs recipe
output to resolve the source frame. On a repeated decoded frame, an optional
`heldTranslation` reports a change in the clip's animated x and y position
since the preceding delivery frame, in composition pixels. Check for a
resolved sample before reading this field.

Pass `skipEncoderProbe: true` to
compute a structural plan with `encoderReadiness: "not-checked"`. A blocked saved picture version
returns `ok: false`. See the [CLI render plan](PRODUCT.md#read-only-render-plan)
for the report fields.

#### Match source video

Share `sourceMatch` between planning and rendering. Set either boolean to
`false` to leave that setting under ordinary render control. The frame rate
is independent. This example assumes a moving video source, a common
oriented size, a known stream bitrate and a new output path.

```ts
import { planVideoRender, renderVideo } from '@opencut/sdk';

const file = 'edit.sequence.ts';
const output = 'master.mp4';
const options = {
  sourceMatch: { resolution: true, bitrate: true },
  outputFrameRate: { numerator: 60, denominator: 1 },
};
const plan = await planVideoRender(file, output, options);
console.log(plan.delivery, plan.encoder.settings.rateControl, plan.warnings);
if (plan.ok) await renderVideo(file, output, options);
```

[Source matching](PRODUCT.md#match-source-video) can throw before returning a
plan, for example on mixed dimensions. To choose a size explicitly, set
`sourceMatch.resolution` to `false` and supply `outputSize`.

#### Plan approved audio reuse

Pass `approvedAudio: 'approved-review.mp4'` to `planVideoRender` to compare
the timeline encode with the approved AAC. Add `copyApprovedAudio: true`
only when the approved track should replace the mix. Check
`plan.audioReuse?.status` and read `reason` when blocked. An eligible
direct copy reports `mode: 'copy'` and omits the timeline comparison.

These two options apply to planning only. For delivery use
[`render --audio-from`](PRODUCT.md#copy-an-approved-audio-mix) with the same
picture settings and add `--audio-copy` for direct copy.

#### Inspect video enlargement

Read `videoResolution` on the plan or render result. A pending recipe can
provide estimated dimensions. Check for `upscales` before reading intervals
and keep the status with any measurements you display. Use an unused output
path and pass the same parameters and render settings as the intended export.

```ts
import { planVideoRender } from '@opencut/sdk';

const plan = await planVideoRender('edit.sequence.ts', 'planned.mp4');
for (const shot of plan.videoResolution) {
  const { assetId, clipId, status } = shot;
  if (status !== 'resolved') console.log(assetId, clipId, status);
  if (!('upscales' in shot)) continue;
  for (const { startSeconds, endSeconds, peak } of shot.upscales) {
    console.log({
      assetId,
      clipId,
      status,
      startSeconds,
      endSeconds,
      compositionFrame: peak.frame,
      source: peak.effectiveSource,
      output: peak.outputCoverage,
      scale: peak.deliveryScale,
    });
  }
}
```

The [warning thresholds](PRODUCT.md#video-resolution-and-enlargement) are
advisory. Use `plan.ok` to check whether delivery is blocked. The [external animation example](DESIGNS.md#cut-an-external-animation-by-shot)
also checks frame order and audio timing in the exported MP4.

### Recovery and portable projects

```ts
import {
  inspectVideoBuild,
  packageVideo,
  renderVideo,
  verifyVideoPackage,
} from '@opencut/sdk';

const processing = { cacheDirectory: './recipe-cache' };
const status = await inspectVideoBuild('src/edit.sequence.ts', { processing });
console.log(status.state, status.steps, status.renders);

await packageVideo('src/edit.sequence.ts', './bundle', {
  root: '.',
  resources: ['src/captions.txt'],
});
const verified = await verifyVideoPackage('./bundle');
await renderVideo(verified.entry, 'delivery.mp4', { processing });
```

Use the same inputs, cache, and quality profile when inspecting or retrying a
build. `inspectVideoBuild` hashes inputs and reports checkpoints for the
current revision. If you called `renderVideo` at default quality with
`burnSubtitles: false`, inspect it with `{ preview: true, quality: 'quality' }`.
A recipe step can be reusable while still staged. A render with a valid
published file can also carry a
`lastAttempt` from a newer retry. See [build recovery](PRODUCT.md#build-recovery).

Pass `params` to select the composition and `signal` to cancel
`packageVideo`, including during TypeScript evaluation. The returned
`entry` points to the resolved definition. The manifest names the original
editable source and its relative imports. See the
[portable project rules and backend requirements](PRODUCT.md#portable-projects).

### Parameterized builds

`defineVideo(shape, compose)` infers the type of `compose`'s argument from a
strict Zod shape. Import the schema builders as `videoParams` from
`@opencut/sdk`. Pass a JSON object as `params` to `compileVideo`,
`renderVideo`, or `inspectVideoRecipes`. The resolved parameters and
definition fingerprints are available in `CompiledVideo.build`. The
compiled project and its build record are deeply frozen. See the
[authoring example](DESIGNS.md#reusable-functions-and-parameters).

```ts
import { batchRenderVideo, renderVideo } from '@opencut/sdk';
import type { VideoVariant } from '@opencut/sdk';

const file = 'examples/video/short-batch.sequence.ts';
const variants = [
  {
    id: 'wide',
    params: {
      layout: 'wide',
      title: 'Studio dispatch',
      subtitle: 'From the studio',
    },
  },
  {
    id: 'tall',
    params: {
      layout: 'tall',
      title: 'Studio vertical',
      subtitle: 'A closer look',
    },
  },
  {
    id: 'square',
    output: 'field-square.mp4',
    params: {
      layout: 'square',
      title: 'From the field',
      subtitle: 'On location',
      footage: 'field',
      music: 'location',
    },
  },
] satisfies VideoVariant[];

await renderVideo(file, 'wide.mp4', { params: variants[0].params });
const batch = await batchRenderVideo(file, variants, {
  outputDirectory: './outputs',
  concurrency: 2,
  processing: { cacheDirectory: './recipe-cache' },
  onProgress: (event) => console.error(event),
});
const retryIds = batch.variants
  .filter(({ status }) => status !== 'completed')
  .map(({ id }) => id);
```

Use `params` to change the edit and `delivery` to change the output.
For example, to export the same cut twice, reuse its parameters and give
each variant its own ID and [delivery settings](PRODUCT.md#batch-rendering).

```ts
import { batchRenderVideo } from '@opencut/sdk';

const file = 'examples/video/short-batch.sequence.ts';
const params = {
  layout: 'wide',
  title: 'Studio dispatch',
  subtitle: 'From the studio',
};
const result = await batchRenderVideo(
  file,
  [
    { id: 'master', params },
    {
      id: 'social',
      params,
      delivery: {
        resolution: '1080p',
        fps: 30,
        codec: 'h264',
        videoBitrateKbps: 8000,
      },
    },
  ],
  {
    outputDirectory: './deliveries',
    deliveryReports: true,
    processing: { cacheDirectory: './recipe-cache' },
    render: { sourceMatch: { resolution: true, bitrate: true } },
  },
);
```

Check `result.ok` and the status of each entry in `result.variants`.
Here `master` uses the footage's size and bitrate. For `social`, either
`resolution` or `outputSize` overrides source size matching, and
`videoBitrateKbps` overrides bitrate matching independently. If you omit
only the bitrate, OpenCut still reads it from the footage. For a text-only
cut, turn off both source matches or override both in each variant.

Fix a failed entry and pass its ID in `only` to retry it. Results are in
manifest order. Each has an ID, output path, elapsed time, and status.
Completed results contain the verified render and its build record in
`render.build`. The record includes any frame range or size cap applied by
the renderer. Pass `deliveryReports: true` to save a
[delivery report](PRODUCT.md#delivery-reports) next to each completed MP4. Read
its path from the variant's `render.renderReport`. Failures contain the phase,
error code, and message. Cancellations record the reason.
Pass an `AbortSignal` to cancel active and queued work, or enable `failFast`
to stop on a variant failure. An exception from `onProgress` cancels the batch
and rejects the call after cleanup. Invalid manifests and duplicate output
paths reject before the scheduler starts. See the [batch limits and file
contract](PRODUCT.md#batch-rendering).

### Professional Dialogue Mix

Call `analyzeVideoMix(compiledVideo, options)` to generate dialogue and music curves and verify delivery loudness without rendering picture. Mix-enabled export and clip preview results include `audioMix`. See [definition and SDK examples](DESIGNS.md#professional-dialogue-mix).

Pass `musicSelection: { candidate: 'soft-bed', matchLoudness: true }` to
`compileVideo` or `renderVideo` to override the definition's
[music selection](DESIGNS.md#compare-music-candidates). A clip preview or
`renderCompiledVideo` uses the selection from the compiled revision. Read
`musicComparison` for the selected track and source provenance, and
`musicLoudness` for the target and applied gain when loudness matching is
enabled.

### Declarative graphics

`compileVideo`, `renderVideo`, `watchVideo`, `batchRenderVideo` and
`packageVideo` accept `.sequence.ts` definitions. Pass `params` to use a
declared variant. Use `videoDefinitionFormats` and
`videoGraphicsCapabilities` for discovery. `inspectGraphicFrames(video, frame)`
returns source time and backend information for the graphic samples chosen
by the compiled plan, without launching Chromium.

Use `defineGraphicScene` for a typed node tree or `createPresetScene` for
a sized preset.
See [scene contracts, motion and optional adapters](DESIGNS.md#graphics).

### Place a reusable sequence

The [placed cards definition](../examples/video/placed-cards.sequence.ts) uses one
title and logo twice. Each placement has its own scope. To address the second
title, use `videoId('outro', 'title')`.

#### Local clocks and sequence audio

Supply the host frame rate and the sequence’s local rate. The example plays 24 fps
material at double speed on a 30 fps host. A TypeScript wrapper can forward
`undefined` for `speed` or `volume` to preserve the authored speed or gain.
`volume: 0` and `muted: true` both silence the instance. Use an [audio bus](DESIGNS.md#shared-track-effects)
to process the sum of its tracks.

#### Retiming stills on a video track

Pass the host assets so placement can distinguish a still’s display span from
a footage trim. The logo’s source range, `[12, 60)`, gives it 48 local frames
of display time. At double speed that lasts one second. In the intro the logo
follows the title and occupies host frames 30 through 59. Inspect the join with
`opencut timeline inspect examples/video/placed-cards.sequence.ts --metadata-only --frame 30 --json`.

### Source time maps and ramps

Use the returned clips on a video or audio track. Use a different ID for
each call. The example plays one second of material in one second, starting
slowly and speeding up. The explicit map hits the same halfway position.

```ts
import { speedRamp, timeRemap } from '@opencut/sdk';

const source = { asset: 'camera', at: 0, frameRate: 24 };
const clips = speedRamp({
  ...source,
  id: 'push',
  sourceIn: 0,
  duration: 24,
  startSpeed: { numerator: 1, denominator: 2 },
  endSpeed: { numerator: 3, denominator: 2 },
  steps: 4,
});
const alternate = timeRemap({
  ...source,
  id: 'custom',
  points: [
    { frame: 0, source: 0 },
    { frame: 12, source: 9 },
    { frame: 24, source: 24 },
  ],
});
```

Output frames are local to `at`, starting at zero. Source positions are
absolute frame numbers at the supplied rate or rational seconds. The final
point is exclusive. Both clocks advance strictly, with segment speeds from
0.25× to 4×. Ramps integrate a linear speed curve at integer frame boundaries
and play each span at its exact average speed. They default to 16 spans or
one per frame for shorter edits. Both helpers allow up to 128 spans. Each
becomes an ordinary clip with its own ID and counts toward render limits.
More steps increase decode work and can introduce audible tempo boundaries.
Check sound at the joins. Use `muted: true` with separate audio if needed.

### Selected speech

See the [working pattern](PRODUCT.md#assemble-selected-speech-when-applicable).
`transcriptDigest(input, { start, end, gap, words })` returns the same rows as
the CLI. `buildSpeechEdit(sources, picks, at?)` takes a map of asset IDs to
sidecars and an ordered mix of `SpeechPick` and [`PhrasePick`](#semantic-timing).
Both use a unique pick `id`, an `asset` and a `segment`.
Both select 1–128 consecutive timed words within that segment. An indexed
pick uses inclusive zero-based `first` and `last` indices. A phrase pick
finds the words again when an insertion changes their indices. For either
kind, provide an exact `quote` to reject stale selections. Use the digest text including
punctuation. OpenCut trims surrounding whitespace from the selected text
and keeps word offsets inside the resulting caption. For example, a timed
span covering `" Hello "` becomes `"Hello"` with `from: 0` and `to: 5`.
`buildSpeechEdit` rejects a segment with missing or invalid word timing
or any entry in `segment.review`, including an empty string. Use `review: []`
for verified external alignment. If you only have segment timing,
`transcriptCues` can still supply whole captions without word precision.

Optional `before` and `after` are
seconds, defaulting to 0.08 and 0.12. Padding stops at the segment boundary
or halfway to the next word. The helper leaves the interior untouched.

The optional timeline origin `at` is rational seconds. The result contains
original-speed `clips`, output `cues` with relative word timings,
the exclusive timeline `end` and a `review` list. These output warnings
identify picks with less lead or tail than requested. The cut succeeded.
Inspect the join at each warning's `at` time.
Input seconds resolve to microseconds. Pass `subtitles: { style: {}, cues: cut.cues }`
for default styling. Omit `subtitles` to keep the clips without captions.
Use the clips on a matching video or audio track. IDs use `clip-` and `cue-` prefixes. Inspect picture
rounding on the project frame grid. Recompute captions after retiming.

External alignments can use the same version 1 transcript shape with
`backend: 'external'`. Supply `source: { path, fingerprint: { bytes, sha256 } }`,
`interval: { start, end }` and ordered, nonoverlapping `segments` with
`id, start, end, text, language, words, review`. Language may be null.
Word `from` and exclusive `to` are UTF-16 indices in segment text. All
start and end values are source seconds, including word times. These pure
helpers read no media. Verify the fingerprint against the asset before reuse.

### Named timeline events

Use `timingRef` with `resolveTiming` to link clips and markers on the existing
timing graph. Editing the line duration moves the payment and its effect.

```ts
import { resolveTiming, timingRef } from '@opencut/sdk';

const line = timingRef('line');
const payment = timingRef('payment', 'delivery');
const cut = resolveTiming({
  authorRate: 30,
  deliveryRate: 60,
  entries: [
    {
      id: 'line',
      start: { fixed: 0, clock: 'author' },
      duration: { frames: 30, clock: 'author' },
    },
    { id: 'payment', name: 'Payment', marker: line.end(12) },
    {
      id: 'effect',
      start: payment.marker(-2),
      duration: { frames: 8, clock: 'delivery' },
    },
  ],
});
const caption = { id: 'caption', ...cut.span('line'), text: 'Paid' };
const effect = cut.clip('effect');
```

`start()`, `end()` and `marker()` take signed frame offsets. The default
clock is `author`. Here the marker lands at delivery frame 84 and the
effect starts at 82. `span` returns rational start and end times for a clip.
Use `cut.graph` as the definition's `timing` and `cut.markers` as its
`markers` when authoring the corresponding clips.

### Semantic timing

Select speech once, then use its output timing anywhere a definition expects
a position. The [coffee demo](../examples/video/coffee.sequence.ts) uses synthetic
alignment and generated test media. The sound is a test signal. Follow the
[checkout setup](DESIGNS.md#checkout-examples), then compare the
default take with the [revised take](../examples/video/coffee.params.json).

```sh
node apps/cli/dist/index.js inspect examples/video/coffee.sequence.ts --json
node apps/cli/dist/index.js inspect examples/video/coffee.sequence.ts --params examples/video/coffee.params.json --json
```

The revised take adds “Now” before the selection and slows the delivery.
The cut starts on “watch” with zero padding. Subtract its source time from
the source time of “pour” to get the word's position in the edit.

| Take     | “watch” in source | “pour” in source | “pour” in edit | Frames at 24 fps, end exclusive |
| -------- | ----------------- | ---------------- | -------------- | ------------------------------- |
| Original | 0.50 s            | 1.25 s           | 0.75 s         | [18, 36)                        |
| Revised  | 1.00 s            | 2.75 s           | 1.75 s         | [42, 66)                        |

Check the `check` marker's frame in each inspection. The caption, badge,
sound effect, B-roll and four-frame fade start together. The B-roll still
uses source frame 12. The following snippet applies the same timing choices
to a reviewed `take.json` with a segment named `demo`.

```ts
import { buildSpeechEdit, createTiming } from '@opencut/sdk';
import take from './take.json' with { type: 'json' };

const cut = buildSpeechEdit({ camera: take }, [
  {
    id: 'demo',
    asset: 'camera',
    segment: 'demo',
    phrase: 'watch the pour',
    before: 0,
    after: 0,
  },
]);
const t = createTiming({ frameRate: 24, cues: cut.cues });
const word = t.speech('cue-demo', { phrase: 'pour' });
const detail = t.during(word, { snap: true });
const caption = { id: 'keyword', ...word };
const insert = {
  id: 'macro',
  asset: 'closeup',
  muted: true,
  ...detail.media(12),
};
const label = { text: { content: 'Slow pour' }, ...detail.still };
const sound = { asset: 'tick', at: word.start, sourceOut: 4 };
```

#### Match rules

- A `PhrasePick` replaces the index pair with a `SpeechPhrase` query.
  Both source picks and cue queries require exact, case-sensitive whole timed
  tokens within one segment or cue. Outer whitespace is trimmed. Keep spaces
  and punctuation between tokens exactly as written. Use the final token's
  actual timed boundary. A trailing period outside it belongs to the extracted
  caption and optional `quote` guard, outside the phrase query.
- Missing, changed or ambiguous matches fail. For a deliberate second match
  use `{ phrase: 'go', repeat: { occurrence: 2, count: 3 } }`. The occurrence
  is one-based. Overlapping matches count. In “go go go”, the second
  “go go” starts at the middle word. A changed total fails.
  A swap of identical words with the same
  count is indistinguishable by ordinal. Prefer a longer unique phrase or a
  dedicated segment when identity matters. Never fall back to the first hit.
- `speech(id)` returns the whole cue's `{ start, end, text }`, even without
  words. `speech(id, query)` requires valid, complete word alignment and
  returns that shape for the match. It converts cue-local word times to
  timeline seconds. Use cues from narration, transcript conversion or the
  final placed sequence. Duplicate IDs and unknown references fail.

#### Place and inspect

`createTiming({ frameRate, cues?, markers? })` uses the canvas rate. Numeric
positions mean frames. Fractions such as `{ numerator: 1, denominator: 2 }`
mean exact seconds. Resolve again on each build with current inputs.

| Method                                          | Decision                                                                                                                                                                    |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marker(id)`                                    | Use an existing timeline marker's frame as exact time.                                                                                                                      |
| `sourceEvent(clip, point)`                      | Map an observed source point through an authored clip's `at`, optional `sourceIn`, required exclusive `sourceOut` and constant speed. Trimmed events fail.                  |
| `offset(point, frames)`                         | Shift by signed whole frames. Negative resulting time fails.                                                                                                                |
| `frame(point)`                                  | First frame at or after the point, including at fractional frame rates.                                                                                                     |
| `during({ start, end }, { lead, tail, snap }?)` | Extend either edge by signed frames, default zero. Negative values trim. Optional `snap: true` rounds both adjusted boundaries up to frames. Empty or reversed ranges fail. |

A window exposes exact `start` and exclusive `end`. Spread `.still` for text,
images or SVG. Spread `.media(sourceIn = 0, speed?)` for timed clips including
audio and video. It calculates the required source out point at the chosen
speed. The compiler checks available media. Use snapped boundaries for
frame-based graphics and transitions. Attach ordinary transitions to stable
clip IDs. For a dissolve, end one window and begin the next at the same
snapped point on one track and leave enough source handles.

Suppose you see the cup lift at 1.75 seconds in the original recording.
At 24 fps that is source frame 42. The original cut starts at source frame
12, so the lift lands at timeline frame 30. Hold a graphic from “pour” to
that lift with the following code.

```ts
const lift = t.sourceEvent(cut.clips[0]!, 42);
const hold = t.during({ start: word.start, end: lift });
```

On the revised take, source frame 42 comes before “pour”. The window fails
because its end precedes its start. Remeasure the action on replacement
footage. These helpers do no recognition or I/O.
Verify sidecar fingerprints and refresh alignment before recompiling.
Inspect `compileVideo(...)`'s resolved `project.clips`, `subtitles`, `markers`
and `transitions`. The timeline stores ordinary decisions. The TypeScript
definition retains the relationships. Use functions, `defineVideo` parameters
and `placeSequence` scopes to reuse them across variants.

See [named timing](DESIGNS.md#named-timing-across-frame-clocks) for relative clip boundaries and markers across two clocks.

#### Replacement take input

See [the replacement example](PRODUCT.md#replace-a-recording-without-repicking-speech-events).
`retargetSpeech({ frameRate: 60, duration: 360, bindings: [{ id: 'cut', edge: 'end' }] })`
returns a named delivery marker at 360 without requiring text. `duration`
(positive) and optional timeline `at` (default zero) accept delivery frames or
exact rational seconds. Use the recording duration including trailing silence.

Optional `cues` are ordered, non-overlapping `{ id, text, start, end, words? }`
objects with recording-relative rational seconds. Use one stable cue ID per
phrase for phrase-only timing. Word `{ from, to, start, end }` spans use
half-open UTF-16 text indices and **cue-relative** rational seconds. Times
must increase and fit inside their parent. For external transcripts use
`retargetSpeech({ frameRate: 60, ...transcriptTake(transcript), bindings })`.
This strict import checks raw word timestamps even on blank or reviewed segments.
It returns zero-based cues and selected duration from the same microsecond-rounded
source endpoints; do not substitute a separately computed sample duration.
Alternatively, pass `buildSpeechEdit` output `cues` and `end` as
`duration` for an edit assembled at zero.

A binding targets `start` or `end` of the recording, a `cue`, or a cue's
literal `selection` using `createTiming().speech` matching rules. The edge
rounds up to the delivery frame before adding signed `offset`. `lockedFrame`
is absolute, already adjusted. Merge returned `entries` with ordinary fixed
or relative entries in `resolveTiming` at the same delivery rate. Keep the
bindings, not the resolved markers, as the input for the next take.

### Frame providers

Both providers use the same source clock and raster dimensions. Set
`renderer: 'provider'` for the TypeScript function below. For
[`renderer: 'external'`](DESIGNS.md#external-frame-renderers), set
`OPENCUT_FRAME_RUNTIME` to the absolute interpreter path before calling
`compileVideo` or `watchVideo` and keep it set through rendering. The script
receives JSON with absolute resource paths and writes raw RGBA bytes to
stdout. Cancellation stops its process group. The TypeScript callback
receives data URLs, an `AbortSignal` and returns a `FramePixels` object.

#### TypeScript callback

Use `import type { FrameProvider, FrameRequest, FramePixels } from '@opencut/sdk'`.
Default-export a `FrameProvider` from a trusted `.ts` file, as in the
[transparent stripe example](../examples/provider/stripe.ts). Return synchronously
or asynchronously `{format: 'rgba8', alpha: 'straight', data}` with exactly
`width * height * 4` unsigned bytes (Uint8Array or Uint8ClampedArray), row-major
sRGB, top left first. Alpha 0 leaves footage visible. Use `props` for JSON
parameters and `resources` for [declared dependencies](DESIGNS.md#typescript-frame-providers).

`sourceTime` is rational seconds: source in plus elapsed project time times
speed. `frame` floors that time on the rational `frameRate` grid; the asset
ends before frame `durationFrames`. A 30 fps project exported at 60 fps samples
project frames before delivery conversion, not 60 distinct provider seeks per
second. Don't depend on request order, wall time or prior frames. One request
runs at a time per renderer. Honor `signal` and release temporary state in
`finally`; failures abort delivery.

`logicalWidth` and `logicalHeight` describe the authored surface. Use `width`
and `height` for the backing pixels. For the full-canvas [example](../examples/provider/overlay.sequence.ts),
`await previewVideo(video).frame(15, 'preview.png', {maxDimension: 1280})`
requests 720×1280; `await renderCompiledVideo(video, 'delivery.mp4')` requests
2160×3840 at the same half-second timestamp. A preview explicitly reusing
delivery pictures uses delivery-sized samples. Smaller authored layers scale
proportionally within graphics surface limits.

### Inspect positions and validate edits

```ts
import { inspectDeclaredPositions, validateTimelinePatch } from '@opencut/sdk';

const reports = await inspectDeclaredPositions('edit.sequence.ts', [
  59,
  { numerator: 2, denominator: 1 },
  61,
]);
const patch = validateTimelinePatch({
  operations: [{ operation: 'caption', id: 'caption1', text: 'Hello' }],
});
if (!patch.ok) console.log(patch.issues);
```

The definition loads once. Numbers are project frames and fractions are
seconds. Results follow input order. For resolved sources, compile once and
call `previewVideo(video).inspectFrame(position)` at each position.
Validation accepts parsed JSON and returns either typed data with kind
`timeline` or `audio`, or the same field issues as the CLI. Unknown fields appear in `keys` relative to the issue path. It does not
load media, check revision identity or write changes.

## Picture rendering on Apple Silicon

Export, single-frame preview and Live Preview send the same timeline samples
to the compositor. The CLI chooses a picture path independently of the
[delivery encoder](PRODUCT.md#export). The CLI and SDK share `RenderEncoderProbe`.
An omitted encoder and explicit `auto` use the same probe and cache key.
A plan with `--skip-encoder-probe` returns provisional settings without
populating the cache. When assembling indexed preview sections or copying
an approved `pictureFrom` stream, the muxer copies the video packets and
skips the video test encode. Audio encoding can still be required.

### Which path runs

- Metal handles eligible layered and animated SDR compositions at the
  working canvas size up to 8,294,400 pixels. Quick previews use their
  requested working size. The renderer accepts 2D graphics rasters, text,
  unprofiled RGB/RGBA PNG stills, and progressive, square-pixel, 8-bit
  limited-range H.264 or HEVC video in MOV or MP4. Video needs a zero
  start time, a supported matrix and matching nominal and average project
  frame rates. Each decoded timestamp must match the requested frame.
- The Rust and FFmpeg path handles other formats, retiming, source windows,
  freeze frames, grades, groups, transitions, delivery resizing and
  persistent lossless picture ranges. The same path handles exports below
  640×360 pixels by area, previews below 320×180 and ordinary single
  unanimated footage exports. On the test machine, sending plain footage
  through an extra process cost more than it saved.
- Unsupported plans bypass Metal. If Metal fails to decode a video sample
  or graphic, allocate a texture or use the GPU, automatic mode discards
  the scratch render and retries once on the software picture path.
  Cancellation and render budget failures still stop the job. Color checks, the audio
  graph, mux, delivery verification and publication rules remain in force.
  Planning reserves space for the software path, including its possible
  lossless intermediates.

To compare paths on a synthetic project, use separate output names.

```sh
OPENCUT_PICTURE_PROFILE=1 opencut render edit.sequence.ts -o automatic.mp4 --encoder auto
OPENCUT_PICTURE_BACKEND=rust opencut render edit.sequence.ts -o reference.mp4 --encoder auto
```

The profile writes Metal frame count, summed GPU command duration and
end-of-job Metal allocation to stderr. Use this diagnostic outside JSON
progress consumers. `OPENCUT_PICTURE_BACKEND=metal` also tries small and
simple eligible projects and surfaces worker errors. Unsupported features
still take the software path. Use `rust` when comparing against previous
software renders at pixel level. Metal and FFmpeg can give different
rounding, edge coverage and resampling, particularly on scaled layers.

If forced Metal reports `Metal raster decode failed`, Sharp rejected a PNG
before upload. Check the source image or the frame produced by the graphics
renderer. Unset `OPENCUT_PICTURE_BACKEND` to restore automatic retries.
FFmpeg may accept a PNG that Sharp rejects. Verify the affected frame
and regenerate damaged images even if the retry succeeds.

### Data flow

1. The timeline planner retains the authored rational clock and track order.
   It evaluates transforms only for active layers, sampling capped playback
   at a stride only when the timing grid allows it.
2. The native worker checks VideoToolbox hardware codec support. AVFoundation
   supplies NV12 pixel buffers. The system chooses the decoder implementation.
   Core Video maps the two planes into Metal without returning full video
   frames to JavaScript. Layers with matching source identity and timing
   share a reader. Identical sizes can reuse a scaled result within a frame.
3. Existing text, SVG, browser and external graphics renderers produce
   transparent rasters. The worker premultiplies alpha and keeps unchanged
   textures. Metal Performance Shaders handles downsampling. A render pass
   places and blends the layers over the canvas. Rotated and fractional
   placements use four-sample edge antialiasing in tile memory. A compute
   pass converts delivery pixels to limited-range BT.709 with centered 4:2:0 chroma.
4. Three shared buffers bound the queue. The worker sends ordered raw frames
   through a private FIFO to the existing FFmpeg encode and audio pipeline.
   This avoids a lossless encode and decode for each transformed layer.
   The FIFO still copies bytes. A requested still reads back RGBA once for
   PNG encoding and the normal frame validation.

#### Caption memory

OpenCut measures text during planning and requests the PNG again when the
caption becomes active. The default text cache holds up to 64 entries and
16 MiB of PNG data, evicting the least recently used entries first. A long
subtitle track can therefore require a second rasterization. The Metal
plan keeps placement information without holding a PNG for every caption.

#### Live Preview workers

On eligible systems, each Live Preview session warms its own Metal worker
at startup. Nearby seeks reuse decoder cursors. Changing the renderer or
backend invalidates both the revision and its cached playback sections.

For scrubbing, the Metal worker retains up to 32 MiB of PNG data between
requests to detect unchanged layers and avoid repeat uploads. The graphics
worker reuses up to four browser surfaces. Idle workers expire after five
seconds. A new source identity invalidates the decoder.

The browser coalesces uncached drag requests, and the scheduler can
interrupt speculative rendering for a requested frame. Playback with
audio still uses short MP4 windows and verified section reuse. Review mode
keeps its prepared movie. Cold browser startup, long GOP seeks, uncached
graphics and audio preparation can still delay playback.

### Reproduce the measurements

From a built checkout with FFmpeg, ffprobe, Python 3 and the existing
[React graphics browser](DESIGNS.md#install-the-optional-react-browser),
use a fresh temporary directory. The script generates its own sources. It
runs each export in a separate CLI process with the VideoToolbox encoder.
Use a new label for each pass.

```sh
pnpm build
unset OPENCUT_PICTURE_BACKEND
work=$(mktemp -d)
export OPENCUT_PICTURE_PROFILE=1
OPENCUT_PICTURE_BACKEND=rust python3 scripts/benchmark-compositor.py "$work" reference
python3 scripts/benchmark-compositor.py "$work" automatic
python3 scripts/benchmark-compositor.py "$work" compare reference automatic
python3 scripts/benchmark-compositor.py "$work" live
python3 scripts/benchmark-compositor.py "$work" play
```

The inputs are two seconds of synthetic test patterns and 48 kHz sine
audio. HD runs at 1920×1080 and 30 fps. UHD runs at 3840×2160 and 60 fps.
Layers uses the same source on five tracks, four scaled translucent insets
and three opacity-animated titles. Titles uses two animated overlays at HD
and one at UHD. React draws a moving lower third with a per-frame label.
Independent uses the same layout as Layers with five separately encoded
videos, each inset using a distinct hue. The short tests include startup
and verification. They do not measure sustained encoding throughput.

The `compare` command checks decoded timestamps, sample counts, color tags,
compressed audio and video SSIM. The `live` run measures individual frame
requests. The `play` run requests the opening playback window immediately
after resolution. Set `OPENCUT_PICTURE_BACKEND=rust`
on either preview command for a software picture reference.

### Check rendering changes

From the built checkout, run these checks with the same browser installed.
Leave backend selection at its default so the tests can exercise fallback.

```sh
unset OPENCUT_PICTURE_BACKEND OPENCUT_PICTURE_PROFILE
node --import tsx --test tests/integration/metal-picture.native.spec.ts
node --import tsx --test tests/integration/anime-graphics.native.spec.ts tests/integration/video-graphics.native.spec.ts
pnpm test:live-preview
```

The Metal suite exercises 65 successive captions, one more than the text
cache entry limit, and checks the delivered frames after a PNG decode
failure. The graphics suites exercise cancellation, shutdown during startup
and Chromium crashes. Run the browser suite separately to check what the
viewer displays during scrubbing, playback and live edits.

## Export local separation checkpoints

Use only trusted release code, configuration and weights. PyTorch pickle loading and HyperPyYAML can execute code. Verify their origin before conversion. The SHA-256 printed by the exporter identifies the converted file only.

Use an offline conversion environment with PyTorch 2.8.0 and the matching upstream Python dependencies already available. The worker needs PyTorch and torchaudio 2.8.0 plus NumPy in the absolute interpreter named by `OPENCUT_AUDIO_PYTHON`. Conversion writes a new file and refuses to overwrite a destination.

### Two overlapping speakers

Use the [SpeechBrain WSJ02Mix release](https://huggingface.co/speechbrain/sepformer-wsj02mix) with SpeechBrain and HyperPyYAML available during conversion. Keep `hyperparams.yaml`, `encoder.ckpt`, `masknet.ckpt` and `decoder.ckpt` together in the local snapshot directory.

```sh
python3 scripts/export-separator.py sepformer-wsj02mix ./wsj02mix ./speakers.pt
```

The exporter loads the three networks directly and traces the encoder, two masks and decoder at 8 kHz. The worker uses a mono reference to order the predictions from each stereo channel. The estimates are narrowband. Speaker order can be ambiguous when the downmix cancels or the estimates are indistinguishable.

### Instruments

Treat [DeFormer](https://github.com/facebookresearch/DeFormer) weights as non-commercial until the specific license is confirmed. Make the matching upstream classes importable during conversion. For a serialized waveform module or a package containing its constructor, parameters and state, run the matching command.

```sh
python3 scripts/export-separator.py deformer-s ./deformer-s.th ./small.pt
python3 scripts/export-separator.py deformer-m ./deformer-m.th ./medium.pt
```

For bare weights, supply the upstream constructor as `--factory package.module:Class` and its release configuration as a JSON object with `--kwargs`. The exporter strictly loads the state. It normalizes stereo 44.1 kHz input using the mono mean and standard deviation and restores waveform levels after the forward pass.

The network must return a waveform dictionary or a tensor with axes batch, source, channel and time. For a tensor, verify the model's `sources` attribute or pass the exact training order with `--order`. For differing source names, pass `--labels` followed by the twelve upstream names corresponding in order to vocals, drums, bass, piano, acoustic guitar, electric guitar, winds, strings, keys, pitched percussion, sitar and effects. Defaults use the OpenCut names with hyphens for spaces. Conversion cannot infer the semantics of unnamed outputs.

### Register the file

The exporter traces six-second windows and checks the reloaded CPU graph against eager predictions on a second synthetic waveform. Shorter windows are zero-padded and cropped by the worker. Set the printed environment variable before starting OpenCut and install the converted file through the separator store for that backend. Its local destination is `~/.opencut/models/<backend>/checkpoint`. Discovery checks the pin, loads the archive and checks its embedded backend and roles. Device availability does not guarantee support for every graph operation.

### Native DeFormer release and custom waveform models

The official v1.0.0 DeFormer-S and DeFormer-M weights are plain weights-and-configuration dictionaries, not serialized modules. Install the trusted release file directly; the worker accepts the official pinned digest, loads weights only, checks the configuration and strictly loads the state. It requires the upstream `deformer` 1.0.0 package in the worker environment. Native inference uses CPU and four-second stereo 44.1 kHz windows. Set the matching `OPENCUT_DEFORMER_S_SHA256` or `OPENCUT_DEFORMER_M_SHA256` to the verified release digest before installing with `models install --checkpoint ... --allow-non-commercial`. The conversion commands above apply to compatible serialized modules or factory-based exports, not the raw v1.0.0 release dictionary.

An explicitly configured custom model can provide other named layouts. Set `OPENCUT_WAVEFORM_MODEL` to a JSON object containing only `id` (starting with `local-`), `domain`, `purpose`, and an ordered `roles` array, and set `OPENCUT_WAVEFORM_SHA256` to the trusted archive digest. Select that ID explicitly. Its TorchScript archive must carry an `opencut.txt` extra file with the ID and roles separated by spaces, accept `[1, 2, 264600]` stereo 44.1 kHz waveforms, and return a dictionary mapping every role to `[1, 2, 264600]` waveforms. The worker pads and crops six-second windows. Verify the model's source, license and output semantics independently.

### Evidence for model selection

The following are published results, not measurements of OpenCut inference. Scores use different datasets and tasks; they do not establish a universal ranking. Listen to representative material and check the license of each exact checkpoint before production use.

| Model                              | Published evidence and practical choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | License and resources                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DeFormer-S / M                     | The [release evaluation](https://github.com/facebookresearch/DeFormer/tree/479901744958475bca09d0c1e52ae088752fb056) reports mean per-stem median one-second cSDR of 7.36 / 7.88 dB on its unreleased 12-stem held-out set and 4.93 / 5.29 dB on public MoisesDB (11 stems, no sitar). Excluding vocals, drums and bass the public scores are 2.52 / 2.84 dB. M is not uniformly better: SFX scores 0.72 / 0.66 and pitched percussion 0.52 / 0.33. Choose these for twelve instrument families when the license permits; M trades a larger model for higher aggregate scores. | [Code and weights](https://huggingface.co/facebook/DeFormer/tree/5e8783ca563f997dc697bc10c0241a1e42d63ee7) are CC-BY-NC-4.0. S has 46.0M parameters and a 184,163,829-byte file; M has 152.5M and 610,106,807 bytes. File size is not peak memory. The upstream evaluation used an H100 80GB on Ubuntu with CUDA; this is neither a minimum requirement nor a local timing. |
| HTDemucs and research alternatives | The [DeFormer paper](https://arxiv.org/html/2612.27220v1) reports on its internal 12-source task retrained HTDemucs 2.36, SCNet L 5.26, BS-RoFormer 5.53 and the paper DeFormer checkpoint 6.59 dB cSDR. These are not S/M or stock HTDemucs results. Its four-source MUSDB18-HQ table reports stock HTDemucs 8.80 dB; scores across tasks cannot be ranked directly. OpenCut's existing HTDemucs path provides vocals and accompaniment.                                                                                                                                      | [Demucs code](https://github.com/facebookresearch/demucs) is MIT; verify the chosen weights separately. Hardware, memory and runtime depend on implementation and checkpoint. SCNet and BS-RoFormer are research comparators, not bundled adapters; check their individual licenses and resources.                                                                          |
| Bandit v2                          | Use the existing speech separation path for dialogue and accompaniment; its 48 kHz speech checkpoint addresses a different task, so the music scores above do not compare its quality.                                                                                                                                                                                                                                                                                                                                                                                         | The [checkpoint](https://zenodo.org/records/12701995) is CC-BY-SA-4.0, with share-alike obligations; review the complete terms for the intended use.                                                                                                                                                                                                                        |
| DeepFilterNet                      | Use for 48 kHz mono noise suppression, not multi-speaker or instrument separation. No comparable separation score is claimed here.                                                                                                                                                                                                                                                                                                                                                                                                                                             | [Code and weights](https://github.com/Rikorose/DeepFilterNet#license) are MIT/Apache-2.0; check the distribution's terms.                                                                                                                                                                                                                                                   |
| SepFormer WSJ02Mix                 | For two overlapping speakers, the [upstream model](https://huggingface.co/speechbrain/sepformer-wsj02mix) reports 22.4 dB SI-SNR improvement on WSJ0-2Mix. This is an 8 kHz narrowband, two-speaker model; its metric and task are not comparable to the music cSDR results.                                                                                                                                                                                                                                                                                                   | Apache-2.0 release. Exported inference can use CPU and supported accelerators; availability does not guarantee every graph operation works on a device.                                                                                                                                                                                                                     |

The catalog's quality and cost values are selection heuristics, not benchmarks. Native DeFormer uses CPU in this integration; hardware acceleration for other exports depends on the model and local runtime. No inference speed or musical accuracy is guaranteed.

## Running tests

After `pnpm install --frozen-lockfile` and `cargo fetch --locked`, run `pnpm test` from the repository root. It checks
the TypeScript sources and builds only the Rust kernel addon. The first run
can take longer while Cargo compiles dependencies. No full CLI build,
Docker, FFmpeg, browser or generated media is required.

| What you changed                             | Focused check                                   |
| -------------------------------------------- | ----------------------------------------------- |
| Timing or other TypeScript logic             | `pnpm test packages/core/src/time.test.ts`      |
| Rust kernels                                 | `cargo test --locked -p opencut-kernels`        |
| Types across packages, CLI, preview or tools | `pnpm typecheck`                                |
| Built CLI or SDK workflows                   | `pnpm test:e2e`                                 |
| Media encoding or decoding                   | `pnpm fixtures:generate` then `pnpm test:media` |
| Browser playback                             | `pnpm build` then `pnpm test:live-preview`      |

Run the last three suites on demand when a change affects their behavior. The end-to-end suite uses Git, Python 3, FFmpeg and ffprobe. Run `pnpm test:tools` to check Git file discovery and Python diagnostics with real executables.
Live Preview uses Playwright's Chromium by default. Set
`OPENCUT_LIVE_BROWSER_PATH` to use an existing browser executable.

### Testing conventions

Use the default encoder when testing automatic selection. For assertions
that depend on repeatable decoded pixels, file hashes or closed groups of
pictures, select `software` explicitly for both renders. Preview tests
without an encoder option can use [softwareEncoderEnv](../tests/integration/software-encoder.ts)
to simulate an unavailable H.264 hardware encoder. Keep the override local
to the test. For hardware-specific checks, require `videotoolbox` and
verify `encoder.selected`.

Use synthetic inputs. [Fixture values](../tests/fixture-values.ts) provides
`fraction`, `testCanvas` and `testTrack` for building definitions. Keep invalid
values intact in negative tests so the production validator sees the original
input. For example, `fraction(30, 0)` preserves the zero denominator.

For integration tests, [writeVideo and writeJson](../tests/integration/write-fixture.ts)
write definitions and requests into your test directory. Reuse the
[media arguments](../tests/integration/media-args.ts) when the stream selection
and output format match. For example, `monoPcm16` maps all audio streams
with `0:a`, while `firstAudioInput(path)` selects only `0:a:0`.

Wait for the event under test and drain the resources your test owns. For a
race, hold the competing operations behind explicit gates. The
[lifecycle tests](https://github.com/dante-teo/opencut/blob/main/tests/integration/lifecycle.test.ts) exercise early
exit, delayed completion and cleanup with controlled children.

### Run one integration test

For built CLI or media tests, run `pnpm build` after changing the source.
`pnpm typecheck` emits declarations but does not refresh the executable.
With a current build, choose the command for the file you want to check.

```sh
# Built CLI, using Vitest
pnpm exec vitest run --mode e2e tests/integration/cli.e2e.test.ts

# Real media, using Node's test runner and synthetic fixtures
pnpm fixtures:generate
node --import tsx --test tests/integration/media-engine.native.spec.ts
```

#### Test selection

After dependency setup, run `cargo test --workspace --frozen`, `python3 -B tests/reference-motion/test_fixtures.py` and `pnpm test`. Vitest resolves workspace imports against source. The routine suite includes internal integration tests and uses the local CPU kernel. It excludes `*.e2e.test.ts` and Node acceptance specs. See [development conventions](../AGENTS.md).

For media acceptance, generate synthetic inputs, then run `pnpm fixtures:validate` and `pnpm test:fixtures`. Use `pnpm test:media` for all native integration files. Choose `pnpm test:consistency` for definitions and watch mode or `pnpm test:conformance` for an isolated serial run and report. Both repeat subsets of the media suite. Full macOS acceptance runs the [conformance set](../scripts/conformance-files.ts) separately from the remainder so each runs once.

For agent context regression checks, build the checkout and run `python3 audits/agent-context/replay.py . --expect pass`. The archived packets and exposure ledgers describe the original checkout.

## Synthetic test media

Run `pnpm fixtures:generate` and `pnpm fixtures:validate` with FFmpeg and
ffprobe on PATH. [manifest.json](../tests/fixtures/manifest.json) is the expected metadata.
Generated inputs go in the ignored `generated/` directory.

### Beauty development fixtures

With the [beauty Python environment](DESIGNS.md#set-up-the-cpu-backend)
configured, run the synthetic checks from the repository root without
downloading any footage.

```sh
"$OPENCUT_BEAUTY_PYTHON" -B tests/fixtures/beauty-effects.py
```

The small-face regression compares the default `glow` settings with the
same edit minus `skinEvenness` on a subject scaled to 60%. Checking the
pixel difference isolates the contribution of evenness when brightening
and smoothing are also active.

`bash tests/fixtures/prepare-beauty.sh` downloads pinned public footage into
`generated/beauty-dev` and extracts two-second, 640×360 excerpts for testing.
The script does not run during normal unit tests.

- `squat.webm` is by FitnessScape under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
  OpenCut trims and downscales it for the body-motion development fixture.
  The camera is fixed and the gym has equipment, straight lines and occlusions.
  [Source and attribution](https://commons.wikimedia.org/wiki/File:Squat_-_exercise_demonstration_video.webm)
- `interview.webm` is NASA Johnson's public-domain footage. OpenCut trims and
  downscales it for the face-motion development fixture. It includes speech,
  blinks, facial changes and a textured background.
  [Source and attribution](https://commons.wikimedia.org/wiki/File:T-60_Seconds_with_Jessica_Meir.webm)

Pass `--held-out` to prepare the two-second, 320×240 CDC half-squat
excerpt. This public-domain excerpt has partial visibility and textured
backgrounds. It remains the regression for strict coverage rejection.
[CDC source and attribution](https://commons.wikimedia.org/wiki/File:Muscle_Strengthening_at_Home_-_Half_squat.webm)

The same opt-in command prepares a separate wide CDC movement excerpt from
17.17 seconds for the arm and leg regression. The crop and covered timestamps
differ from the held-out excerpt at 61.8 seconds. The real-motion regression
checks positive measured head and limb response, valid geometry, and exact
preservation outside the measured influence region.

The command also prepares `held-out/full-body/source.mp4` from 0.6 seconds
of [Jumping jacks and burpees](https://commons.wikimedia.org/wiki/File:Jumping_jacks_and_burpees.webm)
by Taco Fleur. The source excerpt is muted and encoded as 54 frames at 24 fps.
The full-body excerpt and derived comparisons are licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

Use [the full-body definition](../tests/fixtures/beauty-full-body.sequence.ts) with the source's
`analysisRef`. It requests head reduction, arm lengthening, and leg lengthening
over all 54 frames. Acceptance requires all three effects at their requested
strengths on every frame and an independent visual pass under the existing
quality profile. Set `diagnostic` to `true` to collect comparison evidence when
the default strict render rejects incomplete coverage.
The native regression requires a measured response from each control on all
54 frames and checks source timing and geometry bounds.
For the strict run with verified original context, analyze that same excerpt
with `--context-source held-out/full-body/jumping-jacks.webm --context-start 0.6`.
The regression requires the authored strengths on all 54 frames and exact
preservation outside the influence region.

Pass `--native-4k` to prepare two additional source-resolution motion fixtures
in the generated directory. The source files stay at their published
resolution and frame rate.

- `native-4k-motion/source.mp4` uses 2160×3840 footage at 25 fps for side
  profiles, moving hair, and background reconstruction. [Woman Doing Jumping
  Exercise by cottonbro studio](https://www.pexels.com/video/woman-doing-jumping-exercise-2785532/)
- `native-4k-pair/source.mp4` uses 3840×2160 footage at 25 fps for tracking and
  editing one of two people in a wide shot. The leg-length benchmark uses
  `legLength: 0.25` for the first 25 frames, with `visible-result` and a
  requested 4 GiB budget. Expect all 25 frames to meet the visibility floor
  and zero changed pixels in the other person's measured mask.
  [Couple Doing Exercise Together by
  Ketut Subiyanto](https://www.pexels.com/video/couple-doing-exercise-together-4859226/)

Pass `--acceptance-corpus` to prepare additional held-out portrait and
multi-person cases. Source checksums and excerpt settings are in
[prepare-beauty.sh](../tests/fixtures/prepare-beauty.sh).

- The two portrait clips cover speech, smiles, blinks, makeup, and varied
  complexions. The seated speech excerpt supports strict skin and color
  coverage. The tight portrait reports a missing contour where the head
  leaves the frame and bypasses eye enlargement when the eyes close.
  [Smiling portrait by Monstera Production](https://www.pexels.com/video/a-close-up-shot-of-woman-smiling-in-the-camera-6693714/)
  and [seated speech by Alexander Suhorucov](https://www.pexels.com/video/a-woman-talking-and-doing-hand-gestures-6534947/).
- The dance excerpt covers partial visibility and a close embrace. Ambiguous
  intervals pause the edit. Tests can verify the remaining visible person
  stays unchanged. [Dance footage by Mikhail Nilov](https://www.pexels.com/video/two-ladies-dancing-and-hugging-each-other-8670603/).
- The walking clip covers entry, a crossing and reappearance. The
  [source-frame annotations](../tests/fixtures/beauty-walking-anchors.json) identify the walkers
  before and after the overlap and provide explicit reattachment anchors.
  The regression checks zero changes on the unselected walker and explicit
  bypass on the annotated overlapping frames.
  [Walking footage by SHVETS production](https://www.pexels.com/video/men-walking-pass-each-other-9710752/).

Pass `--portrait-geometry` to prepare three more 60-frame clips for facial
geometry. The combined check requests `faceSlim: 0.15`, `headReduce: 0.12`,
and `eyeEnlarge: 0.10` on the first person throughout the clip.

- `glasses-source.mp4` covers glasses, beard, hat, and a moving face.
  The joint edit currently reports missing facial observations and reduced
  contour strength. [Studio portrait by A frame in motion](https://www.pexels.com/video/a-man-nodding-his-head-and-doing-facial-expressions-10515012/).
- `seated-source.mp4` contains a distant face in a seated portrait.
  The joint edit explicitly bypasses regions with inadequate observations.
  [Seated portrait by Thirdman](https://www.pexels.com/video/man-looking-at-camera-8057123/).
- `brick-source.mp4` covers speech, hand movement, and straight background
  lines. The joint edit currently reports contour attenuation. Eye enlargement
  alone at 0.10 achieves complete coverage and preserves the measured pixels
  outside the influence region.
  [Brick-wall portrait by Andres Ayrton](https://www.pexels.com/video/a-man-talking-while-looking-at-the-camera-6548010/).

The same command prepares `studio-source.mp4`, a 45-frame studio portrait
with full headroom, a moving expression, and an earring. Analyze the excerpt
with `--context-source studio-context.mp4 --context-start 4.8`. Apply
`faceSlim: 0.32`, `headReduce: 0.28`, and `eyeEnlarge: 0.10` on the first
person. Expect measurable face and head response on all frames and passing
`visible-result` coverage. The independent playback check has its own gate.
[Studio portrait by Pavel Danilyuk](https://www.pexels.com/video/woman-smiling-and-looking-at-camera-7812511/).

Pass `--vertical-performance` to prepare `native-4k-stance/vertical-grounded/source.mp4`.
The downloaded source is 1440×2560 at 25 fps. The excerpt retains the moving
subject and both feet over a deck and ocean horizon. The benchmark requests
`legLength: 0.25` on the first person for the full second with
`--recipe-memory-bytes 4294967296`. Expect all 25 frames to pass
`visible-result`, with attenuation reported. `complete-coverage` rejects
the attenuation. The side-by-side comparison retains all 25 frames and a
one-second duration. [Exercise footage by Pavel Danilyuk](https://www.pexels.com/video/a-man-doing-a-leg-exercise-8859851/).

## Editing acceptance

### Reproduce

Follow the [checkout setup](PRODUCT.md#opencut-quick-start) with Node 24.12+ within 24.x, pnpm 11.20.0 and FFmpeg with libx264. From the repository root run

```sh
pnpm build
node scripts/evaluate-editing.mjs
```

The [evaluation](../scripts/evaluate-editing.mjs) creates a private temporary directory and removes it on exit. Inputs are 320×180 at 25 fps, three six-second takes with different colors and tones, a two-second silent cutaway and a derived WAV. Transcript words and times are synthetic ground truth. The tests use no credentials, user media or optional models.

## Performance benchmarks

Keep timing runs separate from correctness tests. Use the same fixtures, hardware and build settings for both revisions. For Apple Silicon enhancement and rotation checks with the macOS 26 SDK, run `python3 scripts/t42/benchmark.py t42-local --native-follow-up` with a fresh label. For compositor comparisons, use [the picture benchmark](#reproduce-the-measurements).

From a built checkout with FFmpeg, Python 3 and the generated tests
directory available, run the media engine benchmark. Pass the CLI from
a different checkout or an unpacked release with `--cli`.

```sh
python3 scripts/media-engine-benchmark.py --runs 3
python3 scripts/media-engine-benchmark.py --runs 3 --cli /path/to/other/dist/index.js
python3 scripts/media-engine-benchmark.py --case watch-idle --runs 3
python3 scripts/media-engine-benchmark.py --case live-timeline --runs 3
python3 scripts/media-engine-benchmark.py --case render-cancellation --runs 3
python3 scripts/media-engine-benchmark.py --case cut-export --runs 3
```

Both benchmark drivers record the CLI entry's SHA-256 and the Git revision of
the checkout that contains it. If you built from an exported source archive,
pass its full commit ID with `--source-revision` so the report records the
archive's supplied revision.
SDK and kernel workloads load the packages from the selected build. Workloads
that require packages or capabilities absent from that build report a skip.

The idle watch case uses Linux and strace to count source stat calls while
a synthetic project with local imports sits ready in Live Preview.
The `cut-export` case renders six seconds of 1080p30 footage three ways.
It uses one continuous shot, six one-second cuts in reverse order, and a
late trim starting at frame 7000 of a four-minute video-only source.
Compare the median `elapsedSeconds` and the decoded picture hashes across
runs. Use `--cli` with a separately built baseline to measure the change.
The `live-timeline` case times projection of 128 clips and 20,000 subtitles
at 60000/1001 fps. It hashes the resulting display timeline across repetitions.
The `render-process-starts` case uses strace to count tool starts and
temporary picture-plan file traffic independently of the timed runs.
It also counts bytes transferred by read, write, and copy calls on files
inside the generated workspace. Memory mappings and filesystem reflinks
are outside those syscall byte counts.
`--case codec-waits` counts media-engine child polls while exporting
synthetic rotated footage with the same lossless intermediate path as a render.
`--case recipe-pipe` uses a synthetic passthrough worker with real FFmpeg
decoding, scene timing, and lossless encoding. It records wall time,
sampled process-tree RSS, and decoded frame hashes. Vendor model inference
needs separate platform validation.
`--case held-overlay` measures overlapping static SVG and transparent image
layers at 1080p, including wall time, process-tree RSS, and decoded hashes.
`--case rotated-video` measures a moving, cropped and rotated inset on 1080p
and 4K canvases. It records wall time, process-tree RSS, and decoded hashes.
`--case animated-video` uses the same canvas sizes with animated position,
scale and rotation to measure the cost of staging a changing inset.
`--case watch-decodes` requests six thumbnails and two waveforms while Live
Preview prepares playback for a project with 4K sources. It records response
times, retries, checksums, and the service's process-tree RSS.
`--case watch-source-queue` adds a delayed presentation probe and measures
how soon another source can decode while clips share the pending index.
`--case asset-probes` measures validation of a project with 24 independently
stored sources, including wall time and peak process-tree RSS.
The cancellation case interrupts a software 4K export after two seconds
and measures the time until the CLI returns. It checks the cancellation
exit code, the process-tree sample after exit, and that there is no
published MP4.

The benchmark checks cold and warm previews with eight minutes of
audio analysis, three sampled frames from a 9,000-frame source, and
1080p and 4K software exports from a short sequence of trimmed footage.
The JSON includes elapsed time, sampled process-tree RSS, scratch size,
fixture hashes and hashes of decoded video or PNG output. The repeated SDK
case reports compilation latency and post-GC memory across 160 evaluations.
Use `--case index --case render --case authoring` to measure the workflows
that can run without Chromium. `--case planning` measures compilation and
standalone planning on a 128-clip, 20,000-cue preview timeline near
600 seconds. It records the plan hash and exercises the caption limit
without trying to burn all cues into one export. `--case embedded` compares
repeated exact samples on a synthetic VFR source with a one-shot decode
for every request. Use the same Node, FFmpeg, power settings and
machine for both runs.

After building the checkout, run the focused Live Preview playback checks.
Set `OPENCUT_LIVE_BROWSER_PATH` to a local Chromium executable if you use a
system browser.

```sh
cargo test --locked -p opencut-live-preview
node --import tsx --test \
  --test-name-pattern='^(restarts restore|review reuses|review prepares|capped playback captures|full preview keeps|pausing a 1 fps|cold playback|window playback)' \
  tests/integration/live-preview.browser.spec.ts
```

The native tests cover cached sections, storage during large review swaps
and how long a request waits for a full render. Browser tests check seeking
and reloading a prepared review, playback time across a delayed update and
which animation frames the renderer captures. They also verify the FPS cap
on a long fractional-rate edit, pause and resume at 1 fps, and looping with
short windows or the complete preview. The continuity test delays a window by
four seconds and measures startup time and gaps in picture and audio at window
joins. It also checks the switch to the complete preview. The restart test
checks a tone at a nonzero mix offset, damages one synthetic cache entry
and changes one title across four launches.

For the three-minute animation workload, build the checkout and run
`node scripts/benchmark-live-cache.mjs`. It generates all inputs in a
temporary directory, measures the service process tree with `ps`, and
uses Chromium at accelerated playback speed. The default 640×360, 30 fps
run uses alternating tones for the two dialogue tracks. On macOS, set
`OPENCUT_LIVE_SPEECH=1` to use synthetic dialogue from `say`, a generated
music bed, full-resolution React surfaces and 320×180, 15 fps playback.
Set `OPENCUT_LIVE_CLI` to an earlier build's `dist/index.js` for the
initial preparation, replay and subtitle measurements only. Browser
`waiting` events include seeks and native loop restarts. Use
`OPENCUT_LIVE_TIMINGS=1` to check whether they involved a render.

One macOS run of this workload at 640×360 and 30 fps produced the
following measurements. The projects were 180 seconds long on a 4K60
canvas. The runs overlapped other tests, so these are workload examples,
not isolated throughput measurements. CPU is summed across the CLI process
tree, with 100% representing one core. Memory is the sum of resident sizes.
Both exclude the viewer browser. Timing ends when `playbackReady` is true.

| Measurement                                                 |                    1.12.0 | Continuous preparation |
| ----------------------------------------------------------- | ------------------------: | ---------------------: |
| Cold preparation                                            |                    99.1 s |                 54.2 s |
| Five-second subtitle edit                                   |                    85.0 s |                  4.8 s |
| Reused sections after the edit                              | No section count reported |               36 of 37 |
| Browser waiting events during first minute and replay at 4× |                         0 |                      1 |
| Peak sampled resident memory through the edit               |                  1164 MiB |               1022 MiB |
| Peak sampled CPU through the edit                           |                      444% |                   363% |

The continuous run prepared the first section in about 2.7 seconds. No
new playback sections rendered during the first minute and replay. One
browser waiting event occurred in that interval. A separate run with
synthetic speech at 320×180 and 15 fps recorded zero such events.
Editing the opening while playing the middle took 4.8 seconds to prepare
at 640×360. Appending a three-second outro took 6.9 seconds. Both changed
one section. Changing music volume reused the full picture and took
5.3 seconds including audio encoding.

Before the full file is available, staged video elements can still switch
a few frames late. A separate Chromium test measured 67 ms and 17 ms of
extra video presentation time at two joins with no measured audio dropout.
Across two full loops at 4×, Chromium reported waits of 1.0 and 1.6 ms.
The joined audio and video both started at zero and measured 183 seconds.
After three quick caption saves, the latest generation was ready in 5.3
seconds from the end of the benchmark's edit sequence.

Use the browser benchmark mode to measure warm Live Preview edits and
seeks. Set `OPENCUT_LIVE_CLI` to compare with another built checkout.

```sh
OPENCUT_LIVE_BENCHMARK=1 node --import tsx --test \
  --test-name-pattern='packaged Live Preview' tests/integration/live-preview.browser.spec.ts
```

The report includes individual times and p50/p95 for 20 caption saves and
12 frame steps. It samples peak resident memory across the preview service
and the browser process trees, plus temporary disk occupancy for the service.

On an M1 Max with macOS 27.0.1, Node 24.12.0 and FFmpeg 9.1, the median of
three cold audio-dependent previews dropped from 5.07 to 3.09 seconds
against revision `4e777f4`. Peak sampled scratch use dropped from 220 to
132 MiB and process-tree RSS from 747 to 681 MiB. The warm preview took
1.31 seconds in both builds. The MP4 contact sheet and software exports
were within 2% of the original times. All sampled PNGs and decoded export
video hashes matched.

Build with the macOS 26+ SDK, then run the benchmark from the repository root
with Python 3.11+ and FFmpeg/ffprobe on PATH.

```sh
pnpm build:packages
pnpm --filter @opencut/cli build
python3 scripts/t54/benchmark.py t54-local
```

Use a new label for each run. The harness saves its metrics and playable
outputs under `tests/fixtures/generated/<label>/`. It covers TypeScript
validation, a preview clip, early and late frame seeks, 1080p and UHD
composition with captions and audio, interpolation, super-resolution, a
combined workload with one and two requested workers, a two-worker run
with a 4 GiB recipe budget, and a 30-second
interpolation input. Set `--sustained-seconds` to change the duration.
Optionally pass `--action-fixture` with an existing redistributable 24 fps
SDR excerpt of at least two seconds under the generated fixtures directory
for visual review.

Cold runs use a new build and recipe cache. Warm runs repeat with that cache
and a fresh output file. macOS may retain models between runs. Wall time
includes TypeScript evaluation, probing and output verification. Peak RSS
samples the CLI and its descendants every 50 ms and excludes GPU driver
and system allocations. Inspect the recorded OS pressure and thermal state
before and after sustained runs. Frame metrics use matching dimensions and
exclude the caption area. Interpolation uses held-out frames, and the
temporal comparison scores differences between consecutive pictures against
the same differences in the reference. Review the MP4s for motion artifacts.
Check each case's `exitCode` in `benchmark.json`. The harness records diagnostics
for unsuccessful cases and runs the rest of the matrix.

#### Revision benchmarks

From a source checkout, build the CLI and run the revision benchmark.

```zsh
python3 scripts/revision-benchmark.py --runs 3
python3 scripts/revision-benchmark.py --static-svg --runs 3
python3 scripts/revision-benchmark.py --graphics-only --quality fast --runs 3
OPENCUT_GRAPHICS_BENCHMARK=1 python3 scripts/revision-benchmark.py \
  --graphics-template --quality fast --runs 3
```

The generated vertical project includes independent `--case insertDialogue`,
`--case shortenProp` and `--case replaceOutro` revisions of a common baseline,
plus a burned-in caption edit, a four-frame graphic move and a music-only swap.
Compare `pictureFrames.rendered` and `pictureFrames.reused` for cold and warm
exports independently of `review` rows' `secondsToPlayable`. Missing frame
counts mean that no range report was available, not zero work. The JSON on stdout records
times to playable review and full export, the host and encoder settings,
cold and baseline-seeded cache runs, per-range cache decisions and changed
dependencies, and the costliest graphics tasks. Stage clocks can overlap.
The generated workload records its input hashes and Node version. Use
`--static-svg` to measure the same generated edit operations with static overlays
on a host without the pinned Chromium renderer. Compare runs with the same
graphics backend.
Use `--baseline`, `--caption`, `--glitter`, `--music` and `--marks` to
run the caption, cue and music cases with prepared project definitions. Use
`--music-candidate` if the music revision is a different track selection
from the same definition. Supply `--video-bitrate` to pin a delivery
bitrate for the revision cases. Graphics-only runs measure a transparent React/SVG
wipe at 1080p60 and 4K60. The warm run starts with cached graphic PNGs and
fresh picture ranges. The report includes time to a playable review and
export, individual stage durations, sampled process-tree RSS and scratch
usage, and decoded frame and transparent input checks. Compare stage
durations individually because some stages overlap.
`--graphics-template` measures a built-in `LowerThird` with a pinned image
at the same resolutions. Set `OPENCUT_GRAPHICS_BENCHMARK=1` to record
surface setup, React mount, resource scan and readiness, paint synchronization,
and screenshot timings for individual raster requests.

To reproduce the 1,730-frame picture revision fixture, run the native
integration test after building the CLI. The default run uses a small
canvas on the same 60 fps timeline. Set `OPENCUT_HAT_FIXTURE_4K=1` for
the 2160 × 3840 export. Only generated sources are used. Finish package
and CLI builds before starting the fixture. A parallel rebuild can refresh
bundled graphics files while the export is verifying its inputs.

```sh
OPENCUT_HAT_FIXTURE_4K=1 node --import tsx --test tests/integration/video-picture-revision.native.spec.ts
```

Run `python3 scripts/speech-fixture.py` with FFmpeg and eSpeak NG available
to generate a bilingual fixture with background speech and known word
windows. It prints the path, selected interval and reference times.

The Swift comparison runner in `scripts/speech-analyzer.swift` uses
macOS 26 or later and locally installed SpeechAnalyzer assets. It can
report available locales with `status` and transcribe an audio file
with a specified locale. Compare the same source file and calculate
recognition errors separately from word timing errors.
[SpeechAnalyzer](https://developer.apple.com/documentation/speech/speechanalyzer)

### Marker lookup and motion comparisons

Run `pnpm exec tsx scripts/benchmark-preview-markers.ts` for synthetic timeline lookups. To compare rendered motion, use a built checkout and a fresh results directory.

Use a [built checkout](../README.md#build-from-source) with the [graphics browser](DESIGNS.md#install-the-optional-react-browser), Python 3 and FFmpeg. Run from the repository root.

Pass a **new run directory** to `compare.py`. The script creates missing parent directories. If the run directory already exists, even if empty, it stops with `FileExistsError` before rendering. To repeat a run or retry after a failure, choose a new name in both commands below. This preserves the earlier exports and logs.

```sh
python3 tests/creative-motion/compare.py conformance-results/motion-run
node apps/cli/dist/index.js render examples/motion/studies/garden.sequence.ts --encoder software -o conformance-results/motion-run/bloom.mp4
pnpm exec vitest run packages/graphics/src/recipes.test.ts
pnpm exec vitest run --mode e2e tests/integration/cli.e2e.test.ts
node --import tsx --test tests/integration/anime-graphics.native.spec.ts
```

The script renders the studies and saved first drafts. It checks the timing and visibility thresholds, compares all 144 frames of the matched designs, and checks preview frames 120, 65, 14 and 120 against the export. The repeated preview must match exactly. The separate Bloom command renders the flower example.

If a render fails, check the matching log in the run directory. For example, `studies.log` covers the recipe version and `west/render.log` covers the guided reward draft. The frame comparisons are in `psnr.log`. The script replays saved agent code, so no model calls are needed.

[See the rendered studies](DESIGNS.md#sample-a-movement). In pair.mp4 the left side is the simple baseline and the right side uses the recipes. The third render, manual.mp4, implements the same enhanced design directly. Each arm uses the same artwork, seed 8042, 640×360 canvas, 24 fps, 144 frames, software encoder and 120 second render limit. The same author constructed these controls. The manual arm was written with knowledge of the design. It isolates expression cost and cannot measure spontaneous invention.

| Task                                                    | Simple | Recipes | Matched manual |
| ------------------------------------------------------- | -----: | ------: | -------------: |
| Voice, first frame at 90% settled bright area of O      |     24 |      15 |             15 |
| Index, frames retaining at least 550 bright disc pixels |  48/48 |   48/48 |          48/48 |
| Bloom, visible 15° sectors at frame 120                 |  19/24 |   24/24 |          24/24 |
| Component bytes after Prettier                          |   1940 |    2148 |           3187 |
| Non-whitespace characters                               |   1066 |    1175 |           1829 |
| Local render seconds in one sequential run              |   7.37 |    7.39 |           7.81 |

The word gains nine frames of bright final-letter visibility. The cards travel on staggered arcs with the center painted last. The burst changes from clustered dots to evenly distributed shrinking streaks. All three treatments add a distinct device (echo, curved reordering, directional emission). These measures capture visibility and spatial distribution. They do not measure beauty, audience response or the diversity of a population of agents.

At matched design the new component uses 32.6% fewer bytes and 35.8% fewer nonspace characters. All 144 decoded frames matched the manual control exactly here. The simple design is shorter still. Shared artwork, library implementation and reading the guides are excluded from the component counts. Render times are single observations. Preview frames 120, 65, 14, 120 had mean absolute RGB errors of 1.217, 1.895, 1.055 and 1.217 on a 0–255 scale against H.264. Repeated preview pixels matched. Thresholds in compare.py tolerate codec variation. Inspect the crossing and reading hold on your target machine since local fonts can change the output.

### Compare delivery engines

Use a trusted clean checkout of the pinned competitor, Python 3.11+ for the driver, uv, FFmpeg with libx264, ffprobe, Node 24.12 and the repository's pnpm and native build prerequisites. On macOS or Linux, from OpenCut with dependencies installed, run

```sh
pnpm build
cut=$(mktemp -d)/cutscene
git clone https://github.com/BryceOB13/cutscene "$cut"
git -C "$cut" checkout --detach f1b011dd253f25dcd2048ab1198321e6c3de7fa5
(cd "$cut" && uv sync --frozen --no-default-groups --no-install-project --no-build)
python3 -B scripts/competitive-benchmark.py --cutscene "$cut" --runs 3
python3 -B scripts/competitive-benchmark.py --cutscene "$cut" --runs 3 --hd
node --import tsx --test tests/integration/cli-render-qa.native.spec.ts
```

The [driver](../scripts/competitive-benchmark.py) alternates order and copies identical synthetic BT.709 H.264/AAC inputs to new directories. Six one-second shots run in reverse shot order with forward motion and sound in each, at 30 fps. Default is 640×360. HD is 1920×1080. The driver leaves OpenCut on `auto`, so hardware availability can affect timing. Record the selected encoder when comparing runs. Built-in mastering, encoder presets, receipts and verification work differ. No draft or separate task scoring. This measures CLI delivery cost for the same edit. It does not isolate codec speed.

An independent decode checks shape, rate, codecs, 180 frames, audio duration and nonzero PCM in each second. Each 32×18 grayscale tile must have mean absolute error ≤10 against the expected source tile. The original HD fixture let the unedited source pass with an error of 7.62. Each second now lights a different section of a black strip across the top. Before timing either editor, the driver aborts if the unedited source passes the same picture check. Its worst-frame error was 27.628 in HD and 28.160 at 640×360. This coarse check cannot identify all substitutions, and the continuous tone cannot distinguish audio shot order. The QA tests separately inject shifted passages, missing frames, wrong captions, clipping risk, frozen and black spans, stale reports and truncated output.

The driver polls every 50 ms and stops the measured process group after 180 seconds, 4 GiB observed work files or 8 MiB logs. It cleans per-run directories. Disk observations include final output and sidecars, exclude source and logs, miss short peaks and exclude writes outside the work folder. CPU and RSS use wait4. RSS is a reported high-water mark, not simultaneous memory summed across workers. OS caches can persist. Failed commands abort the run. Keep failures in the experiment record.

## Release builds

Build on Apple Silicon with the Node and pnpm versions pinned in the
repository, Rust and Cargo 1.85 or later, and Xcode with the macOS 26 SDK.
Only the build machine needs Rust, Cargo and Xcode. The release workflow
uses the frozen pnpm lockfile and defaults to macOS 26 with Xcode 26.6.
If the macOS 26 runner is unavailable, select `macos-15` when dispatching
the workflow. This Apple Silicon image builds against the macOS 26 SDK
using Xcode 26.3. VideoToolbox cases that require a newer runtime are
reported as skipped. A tag run or a publication request requires a tag
matching the workspace version.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm release:pack
(cd dist/release && shasum -a 256 -c SHA256SUMS)
```

Use a fresh output directory for a local rebuild, for example
`pnpm release:pack cli dist/release-check`. The packer writes the CLI
archive, Homebrew formula, and `SHA256SUMS`.

The staging tool bundles the SDK, core, media runtime, native addons, Noto
fonts, the Rust media engine and Node addon, the Live Preview service and
browser assets, the Metal compositor, VideoToolbox workers and the macOS RSS helper.
The media package ships `dist/kernel-bindings.d.ts`, generated from the Rust
addon. The installed SDK also includes the Node and React types used by its
declarations. The full Homebrew test links the installed SDK into a separate
project and compiles its fixture with `skipLibCheck` disabled.
It checks the Rust protocol, loads the addon, and checks the Mach-O architecture,
deployment target, library paths and executable versions. The CLI archive
uses sorted paths and fixed timestamps and retains its dependencies' license
notices and package manifests. Rust dependency licenses are under
`libexec/licenses/rust/` in the installed package. See the [libvips build source](https://github.com/lovell/sharp-libvips/tree/v1.3.4)
and [component versions](https://github.com/lovell/sharp-libvips/releases/tag/v1.3.4)
for the shared library bundled with sharp.

### CI and release checks

Every branch push and pull request runs Linux checks and source tests. The [release workflow](https://github.com/dante-teo/opencut/actions/workflows/release.yml) runs only on manual dispatch. It runs routine tests against the build and verifies the package checksums. Select `full` for synthetic media, conformance, browser, installed SDK and Homebrew acceptance. Leave `publish` off for a dry run. The distribution artifact includes the archive, formula and checksums.

### Publish a release

1. Synchronize the root and workspace package versions. Push the release
   commit to `main` and push a matching `vMAJOR.MINOR.PATCH` tag on that commit.
2. Dispatch [OpenCut release](https://github.com/dante-teo/opencut/actions/workflows/release.yml)
   **once on the tag** with `publish` on and `full` selected for changes requiring acceptance. A separate dry run
   is optional and builds its own package.
3. After publication, [update the Homebrew tap](#update-the-homebrew-tap).

The `prepare` job builds the Apple Silicon CLI once. Full acceptance also tests the formula through a temporary tap.
The `linux-ci` job then checks the latest **push to main** run of Linux
development for the exact tagged commit. PR and manual runs
cannot satisfy this check.

If publication stops at `linux-ci`, check the tagged commit in
[Linux development](https://github.com/dante-teo/opencut/actions/workflows/linux.yml).

- **Missing run** — Check that the tag points to a commit pushed as the
  tip of `main`. The gate fails immediately if it finds no matching push.
- **Failed or cancelled run** — Inspect the original push run. For a
  transient failure, rerun that workflow on the same commit. If a code
  fix is needed, release the corrected commit with a matching version tag.
- **Timeout** — The gate waits up to 30 minutes for a queued or running
  check. Each Linux job has a 20-minute limit. Once the matching push
  succeeds, rerun the failed jobs in the release workflow.

The `publish` job has its own 10-minute limit. It verifies the checksums
and tag, then uploads the tested archive, formula and checksums to a new
GitHub release. An existing release for that tag blocks publication.

### Test Homebrew locally

For a local check with `scripts/release/test-brew.sh`, put an isolated
Homebrew installation first on `PATH` and set
`OPENCUT_TEST_BREW_PREFIX` to its absolute prefix. The script checks that
prefix and its Cellar before installing. Pass the archive and formula with
`OPENCUT_BREW_SMOKE=1` for the short release check. The default full check
also accepts a previous archive and formula as arguments three and four to
test an upgrade from that release.

For local release checks, set `PLAYWRIGHT_BROWSERS_PATH` to the cache
containing the pinned Headless Shell to include graphics package relocation.
Software rendering, Lanczos upscaling, and failure handling run on every host.
The recovery check uses a software recipe when offline interpolation is
unavailable. A passing run can include skipped AI cases. Check the
`skipped` entries in `evaluation.json` for the processor or model reason.
From the checkout, pass an installed executable and a new temporary project
directory outside the checkout to retain the results for local review.

```sh
work="$(mktemp -d)"
bash scripts/release/test-workflows.sh "$(command -v opencut)" "$work/project"
```

To keep results from a local Homebrew installation check, set
`OPENCUT_RELEASE_EVALUATION_DIR` to the absolute path of a new directory
outside the checkout before running the check.

The evaluation records input and output hashes, exact decoded cadence,
command timings, sampled process RSS and workspace/cache usage in
`evaluation.json`. The raw doctor and render results identify the host,
worker versions, profiles and cache keys. Sampled process RSS measures
the CLI and observed descendants. Check system memory pressure separately
for allocations outside those processes.

When both UHD outputs are present, check `decodedMedia.uhd.textureFallback`
in `evaluation.json`. For this single-shot fixture, `true` means the renderer
reported a texture loss and used Lanczos for the whole shot. The check
requires the sampled frames to match the Lanczos reference in that case.
Otherwise each sample must differ from the reference.

### Update the Homebrew tap

Once the GitHub release URL resolves, add the generated `opencut.rb` to
`Formula/opencut.rb` in `dante-teo/homebrew-tap`. Verify with
`brew install dante-teo/tap/opencut` or `brew upgrade dante-teo/tap/opencut`.
Use a new version to replace published artifacts.
