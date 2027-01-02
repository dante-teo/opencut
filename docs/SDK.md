# TypeScript SDK

Start with the [channel project guide](PROJECTS.md). Target paths below refer to files inside a project with an `opencut.json` manifest.

A `.shot.ts` or `.sequence.ts` target can import `@opencut/sdk` directly when run by
OpenCut. For editor type checking or to run the examples below directly with
Node, [link the Homebrew SDK into your project](INSTALL.md#use-the-bundled-sdk-from-a-node-project).
Use Node 24.12 or later within the 24.x series. Media execution uses the
bundled media engine and FFmpeg and ffprobe on `PATH`. Use the CLI's
[installation check](CLI.md#check-the-installation) to verify that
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
See [source change recovery](CLI.md#source-changes-during-a-command).

Set `encoder` to `'auto'`, `'software'` or `'videotoolbox'`. The render
result reports the selected encoder and its effective settings. OpenCut
defaults to software and includes `encoder.fallbackReason` when `auto`
selects software after a hardware probe failure. Checkpointed renders
include `outputFingerprint` with the published MP4's byte count and SHA-256.
See [encoder selection](CLI.md#encoder-selection-and-render-progress).

## Verify audio deliveries

Pass the authorized host's parsed candidate record separately from the [verification request](AUDIO_MIX.md#audio-verification). The SDK accepts the same request JSON as the CLI. Keep the definition and parameters fixed across inspection, rendering and verification.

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

## Build narration and captions together

Use `AudioEffect[]` from `@opencut/sdk` for [clip and bus chains](AUDIO_MIX.md#effect-chains). Call `await inspectVideoMix(await compileVideo(file))` to meter decoded delivery audio. Use `analyzeVideoMix` for generated dialogue and music automation when Professional Dialogue Mix is enabled.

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

## Preview and revise exports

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

Use the [CLI contact-sheet command](CLI.md#frame-targeted-contact-sheets) to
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
See [picture cache behavior and storage](CLI.md#reuse-picture-between-exports).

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

## Work with a channel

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

| SDK call                                            | Effect                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `initializeProject(directory)`                      | Creates a new project synchronously and returns its `root` and starter `target`.         |
| `await importAsset(root, 'intro', 'video', source)` | Verifies a managed copy and creates `assets/intro.json`.                                 |
| `sequence(title, intro)`                            | Combines authored shots in order. See [shot composition](PROJECTS.md#author-once).       |
| `await housekeeping(root, actionId)`                | Revalidates one approved action and returns `savedBytes` and, for archival, `archiveId`. |
| `await restoreArchive(root, archiveId)`             | Checks the catalog and rebuild inputs before restoring the source.                       |

Graph inspection and planning run trusted project code. Show the dry run
to the user and obtain approval for the specific action before passing its
ID to `housekeeping`. Recompute the plan after every change. See
[retention and recovery](PROJECTS.md#retention-and-recovery).

## Merge two source revisions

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
before compiling. See [CLI merge options and limits](CLI.md#merge-timeline-definitions).

## React and SVG graphics

Use `describeMotionGraphics(video)` to list Anime.js assets, exposed
parameters and clip ranges. A clip's optional `splitLimits.earliest` and
`splitLimits.latest` are inclusive project frames set by its transitions.
A split point also needs to sit inside the clip.

`editMotionDefinition(video, edit, newId)` returns a resolved definition.
For an import, pass `{ path, name }` as its fourth argument and make the
path relative to the definition. `saveMotionDefinition(video, output, edit)`
validates the revision and writes a new file beside the source. Its options
accept `component` for the TSX or JSX import path and `signal` to cancel a
pending save. See [the edit operations](CLI.md#react-and-svg-graphics).

`VideoDefinition` accepts `GraphicAssetDefinition` on video tracks. Declare
React props at the asset and override them at the placement. The SDK exports
`GraphicAssetDefinition` and `GraphicProps` for typed helpers. `compileVideo`,
`previewVideo`, `renderCompiledVideo` and `watchVideo` share the compiled
graphic sources. `packageVideo` rejects external renderers. See the
[graphics runtime and authoring API](GRAPHICS.md).

## Media recipes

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
[processing limits](CLI.md#media-recipes) for defaults and scope.

### Beauty controls

Import `beauty` from `@opencut/sdk` and spread its result into a tracked
beauty effect. For example, `beauty({ skinSmooth: 35, texturePreserve: 85 })`
returns `{ parameters: { skinSmooth: 0.35 }, skinOptions: { texturePreserve: 0.85 } }`.
Keyframes take normalized parameter values. Skin options stay fixed for
the effect. See [percentage controls](BEAUTY.md#percentage-controls) for
the ranges and [target selection](BEAUTY.md#analyze-and-bind-a-target)
for the required analysis and track IDs.

## 4K60 delivery variants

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
needed. Use the [interpolation prerequisites](VIDEO_DEFINITIONS.md#ai-interpolation)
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
[export verification](CLI.md#post-export-verification) to sample both sides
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

## Layout checks and render planning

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
returns `ok: false`. See the [CLI render plan](CLI.md#read-only-render-plan)
for the report fields.

### Match source video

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

[Source matching](CLI.md#match-source-video) can throw before returning a
plan, for example on mixed dimensions. To choose a size explicitly, set
`sourceMatch.resolution` to `false` and supply `outputSize`.

### Plan approved audio reuse

Pass `approvedAudio: 'approved-review.mp4'` to `planVideoRender` to compare
the timeline encode with the approved AAC. Add `copyApprovedAudio: true`
only when the approved track should replace the mix. Check
`plan.audioReuse?.status` and read `reason` when blocked. An eligible
direct copy reports `mode: 'copy'` and omits the timeline comparison.

These two options apply to planning only. For delivery use
[`render --audio-from`](CLI.md#copy-an-approved-audio-mix) with the same
picture settings and add `--audio-copy` for direct copy.

### Inspect video enlargement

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

The [warning thresholds](CLI.md#video-resolution-and-enlargement) are
advisory. Use `plan.ok` to check whether delivery is blocked. The [external animation example](../examples/external-animation/README.md)
also checks frame order and audio timing in the exported MP4.

## Recovery and portable projects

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
`lastAttempt` from a newer retry. See [build recovery](CLI.md#build-recovery).

Pass `params` to select the composition and `signal` to cancel
`packageVideo`, including during TypeScript evaluation. The returned
`entry` points to the resolved definition. The manifest names the original
editable source and its relative imports. See the
[portable project rules and backend requirements](CLI.md#portable-projects).

## Parameterized builds

`defineVideo(shape, compose)` infers the type of `compose`'s argument from a
strict Zod shape. Import the schema builders as `videoParams` from
`@opencut/sdk`. Pass a JSON object as `params` to `compileVideo`,
`renderVideo`, or `inspectVideoRecipes`. The resolved parameters and
definition fingerprints are available in `CompiledVideo.build`. The
compiled project and its build record are deeply frozen. See the
[authoring example](VIDEO_DEFINITIONS.md#reusable-functions-and-parameters).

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
each variant its own ID and [delivery settings](CLI.md#batch-rendering).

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
[delivery report](CLI.md#delivery-reports) next to each completed MP4. Read
its path from the variant's `render.renderReport`. Failures contain the phase,
error code, and message. Cancellations record the reason.
Pass an `AbortSignal` to cancel active and queued work, or enable `failFast`
to stop on a variant failure. An exception from `onProgress` cancels the batch
and rejects the call after cleanup. Invalid manifests and duplicate output
paths reject before the scheduler starts. See the [batch limits and file
contract](CLI.md#batch-rendering).

## Professional Dialogue Mix

Call `analyzeVideoMix(compiledVideo, options)` to generate dialogue and music curves and verify delivery loudness without rendering picture. Mix-enabled export and clip preview results include `audioMix`. See [definition and SDK examples](AUDIO_MIX.md).

Pass `musicSelection: { candidate: 'soft-bed', matchLoudness: true }` to
`compileVideo` or `renderVideo` to override the definition's
[music selection](AUDIO_MIX.md#compare-music-candidates). A clip preview or
`renderCompiledVideo` uses the selection from the compiled revision. Read
`musicComparison` for the selected track and source provenance, and
`musicLoudness` for the target and applied gain when loudness matching is
enabled.

## Declarative graphics

`compileVideo`, `renderVideo`, `watchVideo`, `batchRenderVideo` and
`packageVideo` accept `.sequence.ts` definitions. Pass `params` to use a
declared variant. Use `videoDefinitionFormats` and
`videoGraphicsCapabilities` for discovery. `inspectGraphicFrames(video, frame)`
returns source time and backend information for the graphic samples chosen
by the compiled plan, without launching Chromium.

Use `defineGraphicScene` for a typed node tree or `createPresetScene` for
a sized preset.
See [scene contracts, motion and optional adapters](GRAPHICS.md).

## Place a reusable sequence

The [placed cards definition](../examples/video/placed-cards.sequence.ts) uses one
title and logo twice. Each placement has its own scope. To address the second
title, use `videoId('outro', 'title')`.

### Local clocks and sequence audio

Supply the host frame rate and the sequence’s local rate. The example plays 24 fps
material at double speed on a 30 fps host. A TypeScript wrapper can forward
`undefined` for `speed` or `volume` to preserve the authored speed or gain.
`volume: 0` and `muted: true` both silence the instance. Use an [audio bus](AUDIO_MIX.md#shared-track-effects)
to process the sum of its tracks.

### Retiming stills on a video track

Pass the host assets so placement can distinguish a still’s display span from
a footage trim. The logo’s source range, `[12, 60)`, gives it 48 local frames
of display time. At double speed that lasts one second. In the intro the logo
follows the title and occupies host frames 30 through 59. Inspect the join with
`opencut timeline inspect examples/video/placed-cards.sequence.ts --metadata-only --frame 30 --json`.

## Source time maps and ramps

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

## Selected speech

See the [working pattern](EDITING.md#assemble-selected-speech-when-applicable).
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

## Named timeline events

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

## Semantic timing

Select speech once, then use its output timing anywhere a definition expects
a position. The [coffee demo](../examples/video/coffee.sequence.ts) uses synthetic
alignment and generated test media. The sound is a test signal. Follow the
[checkout setup](VIDEO_DEFINITIONS.md#checkout-examples), then compare the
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

### Match rules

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

### Place and inspect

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

See [named timing](NAMED_TIMING.md) for relative clip boundaries and markers across two clocks.

### Replacement take input

See [the replacement example](EDITING.md#replace-a-recording-without-repicking-speech-events).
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

## Frame providers

Both providers use the same source clock and raster dimensions. Set
`renderer: 'provider'` for the TypeScript function below. For
[`renderer: 'external'`](GRAPHICS.md#external-frame-renderers), set
`OPENCUT_FRAME_RUNTIME` to the absolute interpreter path before calling
`compileVideo` or `watchVideo` and keep it set through rendering. The script
receives JSON with absolute resource paths and writes raw RGBA bytes to
stdout. Cancellation stops its process group. The TypeScript callback
receives data URLs, an `AbortSignal` and returns a `FramePixels` object.

### TypeScript callback

Use `import type { FrameProvider, FrameRequest, FramePixels } from '@opencut/sdk'`.
Default-export a `FrameProvider` from a trusted `.ts` file, as in the
[transparent stripe example](../examples/provider/stripe.ts). Return synchronously
or asynchronously `{format: 'rgba8', alpha: 'straight', data}` with exactly
`width * height * 4` unsigned bytes (Uint8Array or Uint8ClampedArray), row-major
sRGB, top left first. Alpha 0 leaves footage visible. Use `props` for JSON
parameters and `resources` for [declared dependencies](GRAPHICS.md#typescript-frame-providers).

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

## Inspect positions and validate edits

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
