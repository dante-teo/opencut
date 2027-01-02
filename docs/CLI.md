# OpenCut CLI

Start with the [channel project guide](PROJECTS.md). Target paths below refer to files inside a project with an `opencut.json` manifest.

`opencut --help` lists the primary commands. From a checkout use
`node apps/cli/dist/index.js` after `pnpm build:packages` and
`pnpm --filter @opencut/cli build`. FFmpeg and ffprobe are required for
rendering media. See [Install OpenCut](INSTALL.md).

Use `opencut help timeline patch --json` or another exact command name to
get `details.options` with parser types and repeatability. The usage string
still describes value limits. Patch help adds required flags, an exactly-one
group and two edit examples. Substitute an existing caption ID or the current
audio revision digest. An empty stages list clears processing. Try
`--dry-run` before choosing a fresh `--output` path. For invalid edits,
read stderr JSON `error.issues`. Each issue includes a field path, rule code
and message, with keys for unknown fields, plus a zero-based operationIndex when applicable. Invalid JSON
has code `invalid_json` and an empty path.

```sh
opencut timeline inspect edit.sequence.ts --frames 59,60,61 --view sources --json
opencut timeline inspect edit.sequence.ts --timestamps 1,2,1 --metadata-only --view boundary --json
opencut media window take.mov --start 1 --end 3 --transcript take.json --words --json
```

For batch clocks use a decimal point, as in `--timestamps 00:00:01.500,2`. Commas separate positions. Compact views retain mode and evidence. In sources, audioPresence of `unknown` means a candidate without probe confirmation.

Choose one position flag. Plural flags return a unit and ordered points,
including duplicates, each with the requested string, actual project frame,
time and boundary. Match render samples by compositionFrame. At 30 fps,
project frame 60 corresponds to output frame 120 at 60 fps. Omit `--view`
for full reports. Choose `layers` for visual and audio clips, `sources` for
picture and mixing contributions with individual sourceTime values, or
`boundary` for gap and range checks. Dissolves requiring source duration
need resolved inspection. Media windows default to eight samples. Supplying
a transcript checks its byte count and SHA-256 against the input before
sampling and returns digest rows under `transcript` in source time.
`--words` expands intersecting words. No recognition runs.

```sh
opencut validate edit.sequence.ts
opencut inspect edit.sequence.ts --json
opencut timeline inspect edit.sequence.ts --frame 60 --json
opencut preview edit.sequence.ts --watch --ui
opencut preview frame edit.sequence.ts --frame 60 --output review.png
opencut render edit.sequence.ts --output final.mp4
opencut review audit final.mp4 --definition edit.sequence.ts --json
opencut subtitles export edit.sequence.ts --output captions.srt
```

Use `opencut render --help` for quality, resolution, codec, frame rate and
audio settings. Outputs are new files unless a supported render explicitly
requests `--overwrite`. OpenCut protects source files and their aliases,
including when picture is cached. Use `--json` for machine output and SIGINT
or SIGTERM to cancel foreground work. Render runs in the CLI with FFmpeg
subprocesses.

## Channel projects

Pass the project directory to `project` commands and a target file to editing
commands. Both `.shot.ts` and `.sequence.ts` support validation, preview and
rendering. The nearest `opencut.json` identifies the project.

| Command                                                                                  | Result                                                                                             |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `opencut project init Channel`                                                           | Creates a new directory with a title shot, episode and YouTube profile.                            |
| `opencut project graph . --json`                                                         | Lists targets, imported files, catalog consumers and blockers. Executes trusted TypeScript.        |
| `opencut project import . --asset-id intro --media-kind video --input-file ../intro.mp4` | Copies and verifies media under a new ID. Kinds are `video`, `audio` and `image`.                  |
| `opencut project storage . --json`                                                       | Reports [project storage](PROJECTS.md#project-storage), shared assets and estimated cache savings. |
| `opencut project clean . --json`                                                         | Computes a dry run from the lifecycle policy. All stages default to off.                           |
| `opencut project clean . --apply <actionId> --json`                                      | Rechecks and applies one explicitly approved action. Request a fresh plan before the next action.  |
| `opencut project restore . --archive-id <archiveId>`                                     | Verifies the archive and its dependencies, then restores one managed source.                       |

Select `profiles/youtube.json` with `--profile youtube`. Keep that selection
when recompiling a delivered cut for review. For example, from the new
channel directory, run

```sh
opencut render sequences/episode.sequence.ts --profile youtube -o deliveries/episode.mp4
opencut review audit deliveries/episode.mp4 --definition sequences/episode.sequence.ts --profile youtube --json
```

Stop active sessions before importing, restoring or applying a cleanup action.
See [retention and recovery](PROJECTS.md#retention-and-recovery) for the
eligibility rules, estimates and restore procedure.

## Verify audio deliveries

The authorized host supplies `OPENCUT_FACTORY_CANDIDATE` as the JSON contents of its current `candidate.json`. Keep this value outside project files and request JSON. Use the same host identity for both commands.

```sh
opencut audio capabilities --json
opencut audio verify edit.sequence.ts --request verify.json --json
```

Verification is read-only. Omit `--output`. Use the same `--params` as both renders. The [verification request and evidence](AUDIO_MIX.md#audio-verification) identify the revision, scope and two deliveries. An incomplete or failed result exits nonzero. Missing identity requires a hold. A successful check leaves release approval with the operator.

## Use the bundled agent skill

Run `opencut skills show` to print the bundled `video-editor` skill as Markdown
without installing it in a project. Pass a guide path to `--reference`.

```sh
opencut skills show
opencut skills show --reference references/cli.md
opencut skills show --json
```

List the available reference paths with `opencut skills show --help`.

## Install the project agent skill

Run `opencut skills install` from your project directory to install the
`video-editor` skill at `.agents/skills/video-editor`. See the
[installation guide](INSTALL.md#install-the-agent-skill-in-a-project) for
agent discovery, repeat installs, and JSON output.

## Encoder selection and render progress

```sh
opencut render edit.sequence.ts --output portrait.mp4 --width 2160 --height 3840 --fps 60 --codec hevc --encoder auto
opencut render edit.sequence.ts --output hardware.mp4 --codec hevc --encoder videotoolbox
```

Omit `--encoder` to keep the default software encoder. With `auto`,
OpenCut probes a VideoToolbox session for the requested codec, dimensions
and frame rate and probes software if the hardware check fails.
`videotoolbox` requires a successful hardware session. An explicit
`software` request also checks the exact configuration. A failure during
the full encode is reported as a render failure. Hardware uses bitrate
control, either the supplied `--video-bitrate` or a target derived from
quality, delivery dimensions and frame rate. Software uses the profile's
preset and CRF unless a bitrate is supplied.

In the render result, `encoder.requested` is the selection policy,
`encoder.selected` is the backend and `encoder.name` is the FFmpeg encoder.
`encoder.settings` reports the effective pixel format, rate control and
backend options. `encoder.fallbackReason` is present when automatic
selection uses software after a hardware probe failure. The encoder name
and effective settings participate in encoded picture identity.

For timeline renders, the JSON result and delivery report include
`performance.timelineSeconds` from timeline preparation through verification.
The three wall-clock stages cover preparation and staging, the output pass,
and verification. The output pass can combine composition, encoding and muxing.
Compilation, upstream recipes and final publication fall outside this timer.

`performance.detail` includes audio preparation, peak concurrent picture
workers and the five slowest measured range builds and layer operations.
Layer operations cover text rasterization and staging transformed inputs.
A clip can occur more than once. Cached ranges need no picture workers.
Worker times overlap, and layer work can run inside a range. Adding these
details to the stage times would double-count work.

To investigate a slow export, start with the largest stage and check which
encoder ran. For example, with [jq](https://jqlang.org/) installed, run

```sh
jq '{encoder: (.encoder | {name, fallbackReason}), performance}' final.mp4.render.json
```

If preparation dominates, look at `detail.audioPreparationSeconds`,
`detail.slowestPictureRanges` and `detail.slowestLayerStages` under
`performance`. If the output pass dominates, compare runs with the same
cut, delivery settings and cache state before changing encoders.

The final `render --json` result goes to stdout. Stderr emits JSON lines
with `event: "progress"`. Recipe events carry `stage: "recipe"` plus the
asset, step and status. The renderer reports `preparation`, `graphics`,
`composition`, `audio-analysis`, `audio-mastering`, `encoding`, `muxing`,
`encoding-complete`, `verification`, and `ready`. Direct exports can
composite and encode in the same FFmpeg pass. When an export reuses encoded
picture, `muxing` tracks copying that picture into the new MP4.

`exportElapsedSeconds` measures the whole active render, including definition
preparation in the CLI. `idleSeconds` measures time since a stage change or
frame advance. Quiet stages emit `heartbeat: true` updates. `processedFrames`,
`totalFrames`, `percent`, and `elapsedSeconds` describe the current stage.
An `indeterminate: true` stage has no reliable progress percentage.
`remainingSeconds` is null when unavailable and has `estimateScope: "stage"`
when present. Graphics events include a `clipId` and can report
`browser-capture`, `graphic-rasterization`, `intermediate-writing`, and cache hits.
Composition events can include a `range` on the project frame grid. Its
`startFrame` and exclusive `endFrame` identify the cache range, and its
`processedFrames` counts work within that range. The event's top-level
`processedFrames` counts only frames in the selected clip during preview.

### Whole-export estimates

```sh
render_status=0
opencut render edit.sequence.ts -o final.mp4 --picture-cache .picture \
  --picture-workers 2 --retry-source-change --json >result.json 2>events.jsonl || render_status=$?
jq -Rc 'fromjson? | objects | select(.event=="progress") | {attempt,stage,idleSeconds,overall}' events.jsonl
test "$render_status" -eq 0 || exit "$render_status"
```

This script saves the render exit status before running `jq`. The filter skips non-JSON
diagnostics on stderr. Check the final result in `result.json`. A stage can reach
100% while other work remains. Only `ready` reports `overall.percent: 100`
after publication. Compare determinate percentages within one `attempt`.
A verified source-change retry starts a new attempt with fresh observations.
For `--picture-from`, each temporary encode contributes to its own segment.
A range completes after packet checks, and the revision emits one `ready`
after publishing the final file. If a running revision falls back to a
full render, the attempt number increases.
Preparation, recipes and other unbounded work can report null progress.

The overall percentage weights planned picture spans, layer density, pixels, animated
capture vs still graphics, audio mastering and encoder cost. It reserves
3% for preparation and 3% for finishing. These weights are heuristics.
Direct composition, live mixing and encoding share a pass. Capture and its
intermediate writer share credit. Browser work retains its serial cost
even with parallel picture workers. Verified cache hits add work credit once.

- `remainingSeconds` and the terminal's **stage ETA** cover the current
  stage. During separate composition or audio work, the **export ETA**
  stays pending because the encoder has yet to run.
- `overall.estimatedRemainingSeconds` uses only progress from the current
  final encoding or muxing pass, with a small allowance for verification.
  A change of pass resets sampling. A direct render needs two stable
  observations at least 200 ms apart. After separate picture or audio work,
  the minimum is four observations spanning two seconds. Confidence is
  `unknown` without an estimate, then `low`, `medium` at four samples and
  `high` at eight. Verification can take an unknown time, so its ETA is
  null. Only publication reports zero.
  `bottleneckEvidence: "inferred"` names the active operation without
  diagnosing the device.
- Reasons include `unbounded-stage`, `unobserved-renderer`, `unobserved-stage`,
  `insufficient-samples`, `unstable-throughput`, `waiting-for-dependency`
  and `stalled-progress`. Heartbeats keep the last estimate fixed, withdraw
  it after 10 idle seconds and flag `suspectedStall` at 30. Check the logs
  and existing timeouts before intervening.
- `completedRanges` includes `reusedRanges` once. `remainingRanges` includes
  `activeRanges`. `plannedWorkers` is the scheduling ceiling. Only
  `persistentRanges: true` describes a persistent cache. Future attempts
  still verify entries. No range plan means null counts. Invalidations are
  unavailable when a miss cannot be distinguished from a corrupt entry.

Automation can follow the `stage` field in JSON progress lines on stderr.
Stderr can also contain diagnostics. Cancellation emits
`{"event":"render-status","status":"cancelled"}` and exits with status 130 for
SIGINT or 143 for SIGTERM. The `ready` stage follows publication. Wait for
exit 0 and the final JSON result on stdout before using the output.

**Long renders.** A transform can run for more than ten minutes while
frames keep moving. If it goes ten minutes without frame progress,
OpenCut stops the layer's decoder and encoder and reports a stall.
During picture encoding, FFmpeg progress output resets the ten-minute
inactivity timer. A CLI heartbeat alone does not reset either timer.
Check the stage and frame count to see where work stopped. Authoring,
individual browser captures and recipe steps have separate time limits.

## Upscale an image sequence

Use `process frames` to double the width and height of numbered PNG or JPEG
stills before compositing. For example, upscale the background from an
external renderer, then add characters and text at delivery resolution.
You can work directly from the stills without a movie or a `.sequence.ts` file.

```sh
opencut process frames --input "walk/%04d.jpg" --super-resolution 2 \
  --output "walk-4k/%04d.png" --progress --json
```

Given three 1920 × 1080 files named `0007.jpg` through `0009.jpg`, this
creates `walk-4k/0007.png` through `walk-4k/0009.png`. The command preserves
frame numbers. Set the original frame rate when importing the PNGs into
your compositor.

`--progress` writes one JSON line per completed or reused frame to stderr.
`completed` includes `reused`. New results arrive in batches of up to 16.
With `--json`, stdout contains a single summary. Running the example a
second time with unchanged files produces this result.

```json
{
  "output": "walk-4k/%04d.png",
  "frames": 3,
  "reused": 3,
  "width": 3840,
  "height": 2160,
  "first": 7,
  "last": 9
}
```

### Frame sequence requirements

- Use one `%d` or zero-padded field such as `%04d` in each filename. Numbers
  must be consecutive and can start at zero or higher. Choose a separate
  output directory. OpenCut creates it if needed.
- Supply opaque 8-bit RGB frames of the same size, with even dimensions up
  to 1920 × 1080 or 1080 × 1920 and at most 64 MiB per file. Bake rotation
  into the pixels. Composite transparent layers after upscaling.
- OpenCut converts embedded ICC profiles to sRGB before inference and
  assumes untagged RGB is sRGB. Output is RGB PNG. The model uses 8-bit
  4:2:0 internally, so check fine colored lines at delivery size.
- Use Apple Silicon with macOS 26+ and VideoToolbox low-latency
  super-resolution. Check `opencut system inspect --json` for support.
  For frames too large for one 2× pass, OpenCut uses overlapping tiles up
  to 960 × 540 and discards internal margins. Each frame is independent.
  For timed video and temporal processing, see [AI enhancement](VIDEO_DEFINITIONS.md#ai-enhancement).

### Resume or rebuild a sequence

Keep the hidden verification files beside the PNGs, for example
`walk-4k/.0007.png.opencut`. They record hashes for the source and processor
settings and for the published PNG. Each run checks the files again.

| Situation                                                    | What to do                                                                                                                                                      |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interrupted job or missing output PNG                        | Repeat the same command. Verified frames are reused and unfinished frames are regenerated.                                                                      |
| `Stale frame` after a source or processor change             | Add `--overwrite` to rebuild stale managed frames. This also applies to profiled frames made before ICC conversion was added.                                   |
| `Refusing to replace unverified output`                      | Check for an external edit or a missing verification file. Use a fresh output directory to preserve the existing PNGs. Even `--overwrite` protects these files. |
| `Output changed` or `Frame output is busy`                   | Wait for the other writer to finish and check which sequence it published. Use separate directories for competing versions.                                     |
| Missing input number or extra output outside the input range | Restore the missing input or choose a fresh destination for the shorter sequence.                                                                               |

OpenCut locks the output directory while publishing a batch and checks
each destination again under the lock. Frames published before a later
failure remain available for reuse.

For timeline renders, use `render --picture-cache` to resume verified
ranges. [Inspect the render plan](#read-only-render-plan) to see which
ranges need work.

## Frame-targeted contact sheets

```sh
opencut preview contact-sheet edit.sequence.ts --frames 59,60 --timestamps 3/2 --retry-source-change --output edit-qa.png
opencut render edit.sequence.ts --output final.mp4 --picture-cache ./render-cache
opencut preview contact-sheet final.mp4 --render-report final.mp4.render.json --around cuts,captions,picture --from 55 --to 75 --output export-qa.png
opencut preview contact-sheet final.mp4 --definition edit.sequence.ts --frames 59,60 --output decoded-qa.png
```

Frames are zero-based. Timestamps accept seconds, fractions or clock
times. Use `--around` to sample the predecessor and the first frame at or
after each clip start or end, caption start or end, or reported internal
picture boundary. The render report's `pictureRanges` supplies the internal
boundaries for `picture`. Picture-cache renders and local picture revisions
report these ranges.

For MP4 cuts and captions, use a report with `contactTimeline` or pass
`--definition` with the definition revision and parameters used for export.
`contactTimeline` contains `frameRate`, `clips` and `captions` with their IDs
and rational start and end times. When both options are supplied, the
definition supplies clip and caption timing and the report supplies picture
ranges. OpenCut evaluates the definition for this timing and decodes the
supplied MP4 directly.

MP4 input with `--render-report` requires the `outputFingerprint.bytes` and
`outputFingerprint.sha256` fields from `render --json`. A byte-identical copy
passes the check. For an older report missing those fields, use `--definition`
for cut and caption timing, or save a fresh report with a new export to
include picture boundaries.

`--from` and `--to` constrain the half-open range in input frame indices.
An explicit request outside the range or duration fails. Automatic requests
outside the range are skipped. Up to 16 unique frames are allowed.
Requests resolving to the same frame share one tile and retain distinct
reasons. Without targeted options the command samples evenly, using
`--count` if supplied. Columns default to at most four and the tile size
defaults to a 320-pixel long side.

MP4 indexing uses decoded presentation order and each frame's actual PTS.
Timestamp zero denotes the first video frame. An explicit timestamp selects
the last frame at or before that time, including for variable-frame-rate
exports. When timestamps tie, the last frame at that timestamp covers it.
For MP4s, cut and caption boundaries are first rounded up to the project
frame grid. Sampling then uses the first decoded frame at or after that
boundary and its predecessor. The final frame covers its declared duration,
with an average-frame-step fallback when frame duration is unavailable.

The command writes `<output>.json` and prints the same manifest to stdout.
`input` identifies the inspected source. Each sample has its actual `frame`
and rational `time`, its cell `x` and `y`, and a `requests` array. Each request
records its `reason` and either `requestedFrame` or `requestedTime`.
Boundary requests preserve the original timeline time and include `side`
and `adjacentClipIds` when known. With timeline context, each sample has
`clipIds` for its actual frame. An MP4 manifest also gives the average
stream rate in `frameRateRatio`, the `timeBase`, `firstPts` and each sample's
original `pts`. Its `input.fingerprint` contains the byte count and SHA-256
of the inspected MP4. Samples are sorted by actual frame index.

## Layout assertions

Declare `layoutAssertions` in a video definition and run
`opencut validate edit.sequence.ts --json` before rendering. The render command
checks the same requirements before encoding.

`layout.checks` reports the `assertionId`, `objectId`, worst zero-based
project `frame` and `framesChecked` for each resolved segment. Bounds use
`left`, `top`, `right` and `bottom`. Bounds, `tolerancePixels` and
`deviationPixels` use project pixels. A failed check with no measurable
deviation uses `deviationPixels: null` and includes a `reason`.

A required failure exits with status 1. `validate --json` still writes the
result to stdout with `ok: false`. `render --json` writes
`LAYOUT_ASSERTION_FAILED` and the layout results to stderr. Advisory
failures appear in the JSON report and allow rendering to continue.
See [assertion kinds and examples](VIDEO_DEFINITIONS.md#layout-assertions).

### Full source picture coverage

Set `requireFullPicture: true` on a video asset. `validate --json` checks
the composition frame rate. `render plan --json` and `render --json` use
the requested delivery frame rate as well. The `sourceCoverage.checks`
array identifies each asserted asset by ID and reports `complete`,
`incomplete`, or `unverified`. Missing ranges use half-open source frame
indices and source-clock times from the first decoded picture frame.

An incomplete result exits with status 1. Validation and planning print a
report with `ok: false` on stdout. Rendering writes
`SOURCE_PICTURE_COVERAGE_FAILED` and `sourceCoverage` to stderr before
encoding. With `true`, unverified checks include a reason and allow delivery to proceed.
Set `requireFullPicture: 'strict'` to also block an unreadable source clock or
unverifiable recipe mapping. Check `sourceCoverage.fullyVerified` for positive
evidence that every asserted asset was covered by the plan. Neither option
proves pixel visibility through an overlay or the contents of an encoded MP4.

## Copy an approved audio mix

Use `--audio-from` when you have an approved mix and need to render fresh
picture. This example uses a 1080p30 review to supply AAC for a vertical
4K60 HEVC master. You can use the approved MP4 even if its original render
report is unavailable.

```sh
opencut render plan master.sequence.ts --audio-from approved-review.mp4 \
  --width 2160 --height 3840 --fps 60 --codec hevc -o master.mp4 --json
opencut render master.sequence.ts --audio-from approved-review.mp4 \
  --width 2160 --height 3840 --fps 60 --codec hevc -o master.mp4 --json
opencut verify export master.mp4 --against approved-review.mp4 \
  --render-report master.mp4.render.json --expect-fps 60 \
  --audio-master approved-review.mp4 --output master-verification --json
```

The approved MP4 must contain one AAC track in mono or stereo at 44.1 or
48 kHz. OpenCut uses the approved track's sample rate and channel count.
If you specify `--audio-rate` or `--audio-channels`, they must match. The
audio must start at zero and match the delivery duration, including when
the picture frame rate changes.

Both render commands run preflight. By default OpenCut reproduces the timeline mix
as a temporary AAC file and compares its packets and timing before picture
encoding. Use the same timeline mix settings and any nondefault
`--audio-bitrate` from the approved render. Different AAC encoder versions
can prevent an exact match. Recipes that affect the mix must already be
cached. For example, an uncached picture recipe on muted footage can be
built during the render when that footage contributes no audio to the mix.

When the default preflight succeeds, the JSON plan sets `audioReuse.status` to `eligible`
and includes `audioReuse.comparison`. A blocked copy returns status 1 with
`ok: false` and `audioReuse.reason`. For `render --json`, a failed audio
preflight reports `AUDIO_REUSE_PREFLIGHT_FAILED`. The render plan includes
the full approved MP4 size in `storage.components.approvedAudioSnapshot`
and lists the `approved-audio-snapshot` stage.

### Use the approved file as the soundtrack

If the approved AAC should replace any timeline mix, add `--audio-copy`
to both commands. A failed comparison alone does not establish that the
approved file still fits the edit.

```sh
opencut render plan edit.sequence.ts -o final.mp4 --audio-from approved.mp4 --audio-copy --json
opencut render edit.sequence.ts -o final.mp4 --audio-from approved.mp4 --audio-copy --json
```

This skips the reference encode and timeline comparison. It keeps the AAC
format, zero start, duration (within 1.1 ms) and file identity checks.
The plan and delivery report identify this choice with `audioReuse.mode`
set to `copy`. Timing checks cannot tell whether speech still matches a
changed cut. Review sync when the edit changes. Omit mix controls,
`--audio-bitrate` and `--revision-evidence`. Copy mode produces no revision
evidence. When a build tag is present, the approved file's absolute path
travels with the MP4 in `render.audioReuse.approvedMaster` and appears in
the JSON report under `build.render.audioReuse.approvedMaster`.
The tag omits the timeline music selection and audio encoding target.

Copy mode blocks graphics that analyze `source: 'mix'`, including transition
layers. Those graphics would respond to the timeline instead of the copied
AAC. Use strict `--audio-from` for a matching mix or select an explicit
timeline track if that track should drive the graphic independently.

In both modes, after muxing OpenCut compares packet payloads, presentation and decode
timestamps, packet durations, and decoder trim. A failed copy stops
publication. The delivery report records `audioReuse.approvedMaster`,
`audioReuse.content`, `audioReuse.timing`, and `audioReuse.passed`.
Its `outputFingerprint` identifies the muxed master. The verification
command above reports exact audio under `checks.aacPayload` and
`checks.aacTiming`. [Post-export verification](#post-export-verification)

## Read-only render plan

```sh
opencut render plan edit.sequence.ts --output portrait.mp4 --recipe-cache ./recipes --picture-cache ./render-cache --json
```

Use the intended render options and parameters, including `--overwrite` when
planning to replace an existing delivery. Planning uses the same authored-input
protection and report collision check as rendering. A report left beside a moved
MP4 still occupies its path. The plan reads current recipes and cache receipts,
checks required FFmpeg encoders and prints JSON. It does not create
build receipts, cache files or an export. As with other definition commands,
the TypeScript definition and its imports are trusted executable code.

Pass `--skip-encoder-probe` to plan with the requested encoder settings on a
machine where the encoder cannot be tested. The plan still includes delivery
settings, picture ranges, shots, and any requested source samples, with
`encoderReadiness: "not-checked"`. With `--encoder auto`, this mode uses
the preferred VideoToolbox settings provisionally. Normal probes report
`ENCODER_PROBE_FAILED` in JSON errors and preserve the FFmpeg diagnostic in
`error.encoderProbe.detail`. Its `status` distinguishes a failed probe from
an encoder confirmed unavailable in that FFmpeg installation.

`composition` and `delivery` each report width, height, frame rate, duration
in seconds, and frame count. `shots` lists timed video placements and their
nominal source cadence, composition sampling, and delivery sampling. Methods
include `native`, `frame-repetition`, `frame-selection`, and `interpolation`.
The rate is read from source metadata or the declared recipe output. Variable
frame rates can vary within a shot. For a fresh 4K60 composition with selected
shot interpolation, use [`createDelivery`](SDK.md#4k60-delivery-variants).
Output overrides sample and scale the completed composition.

Check [video resolution and enlargement](#video-resolution-and-enlargement)
in `videoResolution`. These measurements are available without `--source-samples`.

`stills` lists each photo placement with its source dimensions, timeline
position, and resolved framing. The source window and visible source polygon
use oriented source pixels. `compositionScale` and `deliveryScale` give
horizontal and vertical pixels per retained source pixel. For example, a
1350 × 2400 source window filling a 2160 × 3840 output scales by 1.60 on both
axes. Animated stills report the first and last placement frames.

`probe --json` exposes `imageIcc` for stills separately from the decoder's
`video.colorSpace`, `colorPrimaries`, and `colorTransfer`. JPEG, PNG, TIFF,
and WebP profiles can report an embedded description and byte count.
The still plan shows the effective BT.709 RGB assumption alongside these
metadata and delivery tags. When it reports an embedded ICC profile, use
a color-managed BT.709 SDR working copy to preserve the intended appearance.

Each shot includes source in and out points and available handles in seconds.
For 4K60 shots with a known camera-time mapping, `originalSource` accounts
for picture-clock trims before and after interpolation.

For a picture-clock trim whose input is available, `recipes[].pictureTrim`
reports the source, clip IDs, requested range, stream starts, and first and
last retained frame timestamps. OpenCut decodes from the container head for
trims near the start, so MP4 edit lists can retain decoder preroll. A later
trim normally seeks and can retry from the start if the seek misses the
covering frame. The report records the strategy used. If the requested
in-point is uncovered, `--json` returns `PICTURE_TRIM_UNCOVERED` with the
trim details and next action in `error.pictureTrim`. For a
trim after an uncached recipe step, the actual input becomes available when
that step finishes.

To trace a warning at delivery frame 73, run
`opencut render plan edit.sequence.ts -o planned.mp4 --source-samples --frames 72,73,74 --skip-encoder-probe --json`.
Use the same definition revision, parameters, recipes and delivery rate.
This looks up at most 128 requested positions without encoding. Read
`shots[].cutSamples` and `transitionSamples` together. Positions outside
sampled video layers (including gaps, stills and explicit freezes) appear in
`sourceSampleRequest.withoutVideoLayer`. A pending recipe can have a layer
but no resolved source frame.

Omit `--frames` and add `--source-samples` to inspect up to two delivery frames at each end of a
shot or transition layer. Each sample identifies its `outputFrame`,
`compositionFrame`, and `sourceFrame`. `sourcePts` is an integer timestamp
on the resolved media clock. Multiply it by `sourceTimeBase.numerator /
sourceTimeBase.denominator` to get seconds. Subtract `firstSourcePts` before
converting to measure time from the first decoded frame. The report compares
samples on the delivery frame grid to identify holds. Interpolation records
include `interpolationInputMicroseconds` for the contributing source times,
relative to the interpolation input.

When a sampled frame repeats the previous decoded frame and the clip's
animated position changes, `heldTranslation` gives the signed x and y
change in composition pixels before group transforms. Inspect consecutive
frames with `--source-samples --frames 0,1,2,3`. For tracking, keep the same
offset on repeats of a source frame. An intentional pan can also produce
this signal. OpenCut leaves authored motion intact.

`pending-recipe` means the cut samples need recipe output. An older
interpolation artifact or a recipe that changes sample mapping later can
report `interpolation-provenance-unavailable`, with `kind: "unknown"` where
the sample origin is unavailable. Reading decoded timestamps can take time
on long sources.

`recipes` lists referenced asset steps by zero-based step index.
`pictureRanges` uses half-open intervals on the project frame grid.
Both report `status: 'reuse' | 'rebuild'` and a `reason`. A
`verified-cache-entry` matched a current cache artifact. A
`scheduled-earlier-range` will reuse an entry built earlier in the same
render. Miss reasons distinguish an absent key, an invalid entry, and an
upstream recipe artifact whose output is needed to know the exact key.
The planner estimates affected range boundaries using declared recipe output
metadata until the output exists. Unaffected ranges use the renderer's exact
keys.

`pictureScheduling` reports the 600-second process timeout, a recommended
maximum range size, and the planned worker count. Large ranges that still
need composition carry `timeoutRisk: "large-picture-range"` based on canvas
size and frame count. Pass `--picture-cache` to break up long ranges and
retain verified work across retries. Repeat the same command after an
interruption to resume from those ranges.

For a large upscale such as 720p to 4K, OpenCut compares raw frame sizes.
When the composed BGRA pixels are smaller than the delivery-size YUV
picture, `--picture-cache` stores those pixels losslessly at project size.
`pictureScheduling.losslessCache` reports the dimensions and pixel format.
The final encode scales and converts color once, then applies the requested
frame rate. A 720p composition still has 720p detail.

See [Plan and resume a long export](EXPORT.md#plan-and-resume-a-long-export)
for a 24 fps to 4K60 example and a disk budget check.

The project-size cache targets at most 2 GiB of raw pixels per range.
The peak estimate counts all new picture ranges and the largest concurrent
layer intermediates. Completed ranges remain on disk. Allow room for them
and the delivery. After interruption the final encode starts again, even
when every picture range is reusable.

With `--picture-version`, inspect `savedPicture` for the decision on the
encoded picture. A blocked version produces a plan with `ok: false` and
exits with status 1. Reusing all picture ranges or a saved encoded picture
requires no FFV1 encoding.

`storage.peakScratchBytes` is a conservative allocation estimate. Read
`estimatedDeliveryBytes` separately for the expected MP4 size. The
`stages` array identifies expected writes, destinations, what OpenCut
automatically reclaims, and what persists on success, failure, or
cancellation. `observed` reports sizes of verified cache media referenced
by this plan and any existing delivery. Free space comes from the nearest
existing ancestor when a destination directory has yet to be created.
Compression, cloning, and overlap between render stages affect actual usage.

Pass `--scratch-budget-bytes <bytes>` to plan or enforce a per-export
budget. The budget counts cumulative metered writes, including source
snapshots, render intermediates, new media cache payloads, and the staged
MP4. It includes completed writes even after their temporary files are
removed. Filesystem metadata, browser profiles, and build receipts are
outside the meter. An export that reaches the limit stops with
`SCRATCH_BUDGET_EXCEEDED` and leaves a previous delivery in place.
With a scratch budget, OpenCut writes lossless picture ranges one at a time.
Each writer uses the remaining allowance until its writes can be measured.
Successful render reports include `storage.observed.accountedWriteBytes`
and `deliveryBytes` as separate measurements.

### Match source video

```sh
opencut render plan edit.sequence.ts -o master.mp4 --resolution source --video-bitrate source --fps 60 --json
opencut render edit.sequence.ts -o master.mp4 --resolution source --video-bitrate source --fps 60
```

Use either option independently on `render plan` and full `render` commands.
Batch and `--picture-from` workflows do not accept these source values.
Matching reads the original
video streams used on the timeline before recipes. It ignores stills, freeze
frames, mattes and graphics. The composition rate remains the default.
`--resolution source` uses the common oriented size. Omit `--width` and
`--height` when using it. Mixed sizes stop the
request and suggest explicit dimensions based on the most clip frames.
Review framing if the canvas aspect ratio differs.

`--video-bitrate source` uses the stream rate rounded to kbps. For mixed
rates the target is the lower weighted median by clip duration, counting
overlapping layers separately. Check `encoder.settings.rateControl` and
`warnings` in the plan. Missing rates require an explicit target or omitting
the flag. The target must be 100–100,000 kbps. Matching a bitrate sets an encoder
target and cannot guarantee the same quality or file size.

### Video resolution and enlargement

`videoResolution` appears in both the plan and the [delivery report](#delivery-reports).
Look up a placement by `assetId` and `clipId`. A file used twice can have
different framing in each clip. Frame numbers use the composition rate,
even when `--fps` changes the delivery rate. The start frame is included
and the end frame is excluded.

For resolved inputs, `sourceSize` uses oriented pixels. The `initial`
sample gives the bounding dimensions of visible source pixels (`effectiveSource`)
and the clipped output footprint (`outputCoverage`). `canvasFraction` measures
polygon area after layer and group clipping, transforms and canvas clipping.
Zero opacity removes coverage. Matte tracks are excluded from picture
warnings. Geometry cannot measure the alpha of individual pixels, blur
spill or occlusion by other tracks. The x and y scales follow the source
axes through rotation and final output scaling.

`VIDEO_UPSCALED` flags a placement covering at least 90% of the canvas with
more than 1.05× enlargement on either axis for at least one continuous second.
Each qualifying interval in `upscales` includes start and exclusive end frames,
seconds and a peak sample. A 1080 × 1920 shot filling 2160 × 3840 for 8,418
frames at 60 fps gives one 2× warning ending at 140.30 seconds. An intentional
enlargement needs no override. The warning leaves `ok` and exit status unchanged.

For example, the first shot in the [external animation review](../examples/external-animation/README.md)
produces this entry in `warnings`. A non-JSON render also prints it to stderr.

```text
VIDEO_UPSCALED: Asset 'opening' (clip-opening) [0.000, 1.000) s: 160×90 → 320×180 (peak 2.00×). Check the delivery source if unintended.
```

For a moving shot, read `upscales[].peak.frame` to find the largest
enlargement in each interval. The opening frame alone can miss a later zoom.
Short zooms and small overlays can have a scale above 1 with an empty
`upscales` array. For automated checks, use the [structured SDK fields](SDK.md#inspect-video-enlargement).

Check the selected files before delivery, especially when using
[review variants](../examples/external-animation/README.md). For recipes, `originalSize`
and `processing` identify the input and steps. `resizeScale` tracks ordinary
enlargement remaining after subsequent resizes. A crop changes the dimensions
used by the next step. Explicit AI super-resolution is recorded separately
in `processing` and does not count as ordinary resizing.

`compositionScale` measures placement of the processed pixels, including the
group transform. `effectiveSource` discounts ordinary enlargement and
`deliveryScale` includes it. For example, resizing 160 × 90 to 320 × 180
before placing it at 1× still reports 2× enlargement at 320 × 180 delivery.
Plans estimate `pending` steps using predicted dimensions. Check the final
report after processing. Missing dimensions without a pending recipe give
`unknown`. These checks cannot detect prior enlargement baked into a file
or verify perceived sharpness.

## Read-only dependency inventory

```sh
opencut inspect dependencies edit.sequence.ts --json
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes --artifact-root ./render-cache --artifact-root ./exports --render-report portrait.mp4.render.json --json
```

The command evaluates the trusted TypeScript definition and its imports.
It reads declared assets and fonts, local modules reached by evaluation
(including Node `#` aliases that resolve to local files), and dependencies
discovered by the React graphics bundler. It creates no
builds, renders or cache entries. Arbitrary paths computed or read inside
authoring code cannot be inferred unless the code returns them as
declared dependencies. Use `--params` to inspect a specific variant.

For [external frame renderers](GRAPHICS.md#external-frame-renderers), the
inventory lists the script as `graphic-source` and each declared `resources`
file as `graphic-resource`. Keep these files when cleaning up generated
frames. Inspection cannot discover imports inside Python or reproduce the
interpreter environment.

`files` reports `relativePath` and any alias `paths` relative to the
definition directory, the physical `resolvedPath`, `bytes` for regular
files, and a `status` of `present`, `missing`, `not-file` or `unreadable`.
`unreadable` identifies an export or render input that inspection cannot access.
`roles` includes every known role and `references` reports each role,
its owner and whether it is directly declared or discovered transitively.
`diagnostics` reports dependency discovery failures with their reference
owners. A missing local module that prevents evaluation yields a partial
inventory with `definitionEvaluated: false`.

`summary.requiredInputs.status` reports `available`, `unavailable`, or
`unknown`. `unavailableCount` counts required files the inspection found
missing or unusable. `unknown` means discovery was incomplete or a requested
replacement failed verification, with no missing paths found so far.
For a cleanup script, this command
exits successfully only when all discovered required inputs are available
and discovery completed.

```sh
opencut inspect dependencies edit.sequence.ts --json |
  jq -e '.summary.requiredInputs.status == "available"'
```

`summary.historicalOutputs.unavailableOrUnverifiedCount` counts known
export paths that are unavailable or whose recorded fingerprints could not
be verified. Use this count to check delivery history separately from
whether the current timeline can reopen.

Build receipts under the default recipe cache or `--recipe-cache` identify
historical cache payloads and published exports for the definition.
`--render-report` accepts the JSON from a completed full render, `remix`, or
local picture revision. OpenCut checks the output at the recorded path.
Relative paths in the report are resolved from the report's directory.
OpenCut checks the definition path when the report includes it. Older remix
reports may omit that field.

With `--json`, inspection failures include `error.code` on stderr.

- `UNSUPPORTED_RENDER_REPORT` means the JSON is invalid or has an unsupported
  shape. Use the saved stdout from a completed render or revision.
- `RENDER_REPORT_TIMELINE_MISMATCH` means the report names a different
  definition file. Inspect the named definition or supply the report for
  the definition you selected.

An `export` role means the current file matched the recorded byte count
and SHA-256. Inspection still returns an inventory when the output cannot
be verified. The reference has the `unverified-export` role and the supplied
report has a `RENDER_REPORT_OUTPUT_UNVERIFIABLE` diagnostic in `diagnostics`.
Use the diagnostic's `reason` to decide what to check.

| Reason                           | What to check                                             |
| -------------------------------- | --------------------------------------------------------- |
| `missing-or-invalid-fingerprint` | Find the original report with a valid output fingerprint. |
| `missing-or-unreadable-output`   | Check the recorded path and access to the export.         |
| `fingerprint-mismatch`           | Locate the exact export recorded in the report.           |

Repeat `--artifact-root` to inventory other directories and recognize
OpenCut cache receipts and their payloads. Payloads must match their
recorded byte count and SHA-256 before they qualify as regenerable.
Files without known provenance are `unclassified`. The scan leaves cache
and project files untouched.

Each file has a `classification` and a `regenerable` flag. `byteTotals`
reports logical sizes by classification across resolved paths. Deliveries
and unclassified files have their own totals alongside regenerable cache
artifacts and other dependencies.

Use `files[].purposes` to decide what to retain. A path can have several
purposes, including when two paths resolve to the same file.

| Purpose             | Use                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `project-input`     | Reopen and render the authored project.                                                    |
| `render-input`      | Repeat the selected delivery with its external audio, picture baseline or baseline report. |
| `delivery-evidence` | Check a past delivery. This includes historical reports found in shared recipe caches.     |
| `regenerable-cache` | Inspect the cleanup plan for eligibility.                                                  |
| `unclassified`      | Review manually.                                                                           |

With `--render-report`, `renderInputs` gives each external path, role, status
and whether it is required. `recordedRenderMissingInputs` lists missing or
unreadable paths from the original command even after a verified substitution.
For older picture reuse reports without a recorded report path, inspection
checks the adjacent `.render.json` for the baseline. Input availability
alone cannot establish that a rebuild matches the delivery.

### Inspect a preserved master after relocation

Ordinary inspection checks the recorded definition before hashing the export.
That protects closeout but can prevent checking a preserved master after a
move. Keep the original report intact. From the new project directory, run
this separate diagnostic with a trusted definition and report:

```sh
opencut inspect dependencies delivery.sequence.ts \
  --render-report exports/day-off-4k60.mp4.render.json \
  --relocated-output exports/day-off-4k60.mp4 --json
```

Pass the original `--params` when applicable. The command evaluates trusted
authoring code and reads the explicitly selected master without rendering.
Exit success means the diagnostic completed. Branch on the JSON findings:

- `definition` and `delivery` each expose the raw `recorded` path, absolute
  `current` path and lexical `location` comparison. Relative records yield
  `unknown` because moving the report preserves relative layout but loses
  the original absolute base.
- Only `delivery.bytes: "match"` verifies the master against the report's
  byte count and SHA-256. Other values use the reasons above.
- `definition.source` compares the build's source digest, including imported
  files and their relative paths. Adjusting imports after a depth change can
  produce `different` while `definition.composition` (parsed definition)
  remains `match`. Neither establishes the identity of all media or runtime
  inputs. A difference may also indicate an unrelated project.
- `missing-or-invalid-digest` requires stronger build evidence.
  `conflicting-definition-paths` means the report and build disagree.
  For `unavailable`, check `definition.error` and restore missing imports or
  graphics. A missing graphic can still leave a parsed composition to compare.
  Follow `nextSteps` and compare with archived inputs. Both `projectIdentity`
  and `timelineEquivalence` remain `unknown`.

Even a normal 1.16.1 render report with a valid output fingerprint can omit
`build.definition` source and composition digests. They may never have been
recorded. If the report includes revision evidence, use [`review audit`](#delivery-audit)
with the trusted definition and original parameters to check resolved revision
keys. Definition-based audit may prepare recipes. Without revision evidence
or digests, a stronger comparison requires archived inputs.

Run ordinary dependency inspection separately for delivery and preview to
check shared assets. This mode rejects cleanup and closeout options. It
doesn't map ownership or issue a plan. Filename matching, automatic path
rewrites and directory searches cannot establish ownership. No registry
or re-render is needed to check delivery bytes.

### Plan recipe cache cleanup

To inspect the default recipe cache without deleting anything, run

```sh
opencut inspect dependencies edit.sequence.ts --cleanup-plan --json |
  jq '.cleanupPlan | {recipeUsage, eligibleBytes}'
```

`recipeUsage.byDefinition` lists every definition with recorded ownership
of a recipe directory in the selected cache. A project with several
definitions can have several rows. Each row gives the `definitionPath`,
`exclusiveBytes` attributed only to that definition and `sharedBytes`
also attributed to other definitions.

For example, if two definitions share a 1 GiB entry, both rows include
1 GiB in `sharedBytes`. Use `recipeUsage.totalBytes` to count the entry
once. That total also includes `unownedBytes` with no recorded owner.
Only `cleanupPlan.eligibleBytes` measures what this plan proposes to remove.
Even an exclusive entry can still be needed by the current cut.

The figures cover logical file sizes in recipe directories. This command
checks recorded recipe ownership for a target. For a channel-wide dry run
using the lifecycle policy in `opencut.json`, use `opencut project clean . --json`.
The two commands issue separate plan and action IDs.

To inspect a custom cache and apply a reviewed plan, keep the same
definition, cache path and inspection options across all three commands.

```sh
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes --artifact-root ./exports --render-report final.mp4.render.json --cleanup-plan --json
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes --artifact-root ./exports --render-report final.mp4.render.json --apply-cleanup "$plan_id" --dry-run --json
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes --artifact-root ./exports --render-report final.mp4.render.json --apply-cleanup "$plan_id" --json
```

`cleanupPlan` lists absolute paths under `keep`, `eligible`, and `uncertain`,
with a `reason` and regular-file `bytes` for each item. A missing or
non-file inventory entry can have `bytes: null`. Paths to recipe entries
refer to whole directories. The plan performs no moves or deletions.

- `keep` includes known project inputs, deliveries, build receipts, and
  recipe entries used by the current timeline, an existing delivery, or
  another timeline in the same cache.
- `eligible` includes unused verified recipe directories attributed only to
  the selected timeline. OpenCut verifies the media and any interpolation
  sample sidecar recorded in the recipe receipt.
- `uncertain` includes entries without ownership evidence, directories
  with unexpected contents, and unclassified artifacts. Incomplete build
  receipts or dependency discovery prevent eligibility.

Set `plan_id` to the reviewed `cleanupPlan.planId` and reuse the inspection
options when applying it. Dry run reports `eligibleBytes` and the proposed
removals. Apply rechecks the reviewed files and ownership, reports
`removedBytes` for files actually unlinked, and returns `plan-changed`
or `cache-in-use` when a new review or retry is needed.

Ownership comes from recorded builds in the selected recipe cache.
Account for projects that use this cache without build receipts before
applying a plan.
For recipe directories, `referencedBy` lists definition paths from build
receipts. If entries are unexpectedly under `uncertain`, check
`cleanupPlan.receiptDiagnostics`. Each diagnostic gives the receipt path,
its shape (`current` or `unverified`), and the blocking reason. Unreadable or unsupported receipts prevent cleanup.

The dry run repeats `receiptDiagnostics` and `uncertain` alongside the
proposed changes. `--artifact-root` broadens the inventory.
Only verified entries in the selected recipe cache can appear in `eligible`.
Picture caches, audio mix caches, untracked previews, and unrecognized
temporary files require manual review.

### Delivered project closeout

```sh
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes \
  --render-report final.mp4.render.json --closeout --cleanup-plan --json
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes \
  --render-report final.mp4.render.json --closeout --apply-cleanup "$plan_id" --dry-run --json
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes \
  --render-report final.mp4.render.json --closeout --apply-cleanup "$plan_id" --json
```

Use the plan ID from the closeout inspection. The report must identify the
selected definition and match the delivered MP4's fingerprint. Closeout can
include recipe outputs still used by the retained timeline. Each eligible
directory must have exclusive ownership in the cache's build receipts and
match a recipe that the current definition can rebuild with available inputs.
Other timelines recorded in the same cache, uncertain entries, source
dependencies, delivery files, and receipts stay protected.

If the report records `audioReuse.approvedMaster`, losing that file can
prevent the original command from running. The path appears in
`cleanupPlan.missingInputs` and blocks closeout. To check a retained AAC
track, supply it explicitly.

```sh
opencut inspect dependencies edit.sequence.ts --recipe-cache ./recipes \
  --render-report final.mp4.render.json --audio-from retained.m4a \
  --closeout --cleanup-plan --json
```

OpenCut verifies the delivered MP4's fingerprint and reruns audio reuse
preflight using the recorded output frame rate, mix edits and music selection.
It then checks AAC packet contents and timing against that MP4.
This optional preflight can render temporary reference audio for a timeline
mix. A successful check reports `replacementAudio.status: "verified"` and
protects the replacement. A missing original still blocks closeout if the
project also uses it. Reuse the same options for dry run and apply.
The report and project remain unchanged. Supply the replacement on the next
render and retain `--audio-copy` if the original used it.

The closeout dry run shows `wouldMove`, with paths, reasons, and estimated bytes.
Apply rechecks the plan under the cache lease and moves eligible directories to
the OS Trash on supported macOS and Linux filesystems. The report lists `moved`
and `movedBytes`. `permanentlyReclaimedBytes` is zero. Recover a moved cache
directory from Trash using the reported original path. On macOS, you can also
drag the directory out of Trash and return it to the reported path.

## Delivery reports

`render`, `remix`, and `batch` write a report beside each completed MP4.
For `final.mp4`, keep `final.mp4.render.json` with the video. The report
records the export fingerprint, editable definition, encoding settings, and
OpenCut, FFmpeg, and FFprobe versions. Revision evidence records the timeline
dependencies and encoded picture hashes for later reuse.

Compare [`videoResolution`](#video-resolution-and-enlargement) with the
saved plan, especially for recipe steps marked `pending` during planning.
The report describes the geometry used to compose the picture. Use
[post-export verification](#post-export-verification) to check the actual MP4.

When the definition requests full source picture coverage, the delivery
report includes `sourceCoverage` with `basis: "timeline-sampling-plan"`
and `encodedMp4: "not-checked"`. Encoded output checks have their own
verification results.

With `--json`, a single render or remix also prints the report and gives its
path in `renderReport`. Batch JSON lists each completed variant's report path
in `variants[].render.renderReport`. If you redirect stdout, use a separate
filename. The shell creates a redirected file before OpenCut checks the
automatic report path. Pass `--render-report` to commands that accept it when
you keep a report elsewhere, including JSON saved from earlier versions.

If an export exceeds the packet verification buffer, the report still keeps
the fingerprint and render settings. `revisionEvidenceUnavailable` gives the
reason. Use a full render for later picture changes to that delivery. Pass
`--revision-evidence` to require complete evidence. The render fails before
publishing if that scan hits the buffer limit.

Choose a new output path if an unrelated file occupies the report path.
`render --overwrite` can replace a regular MP4 and its existing OpenCut
report. OpenCut stages the report before committing the MP4 and restores the
previous report if the MP4 commit fails. If the process is forcibly stopped
during publication, check the pair with
[`inspect dependencies --render-report`](#read-only-dependency-inventory)
before reusing it. A mismatched pair is reported as an unverified export.

## Delivery audit

```sh
opencut review audit final.mp4 --json
opencut review audit final.mp4 --definition edit.sequence.ts \
  --render-report final.mp4.render.json --strict --json
opencut review audit assembled.mp4 --definition edit.sequence.ts --params job.json \
  --boundaries 600,1200 --audit-options checks.json --output audit --json
opencut review export assembled.mp4 --marks audit/marks.json --output playback
opencut preview contact-sheet assembled.mp4 --frames 599,600,601 --output seam.png
```

The MP4 is read-only. File-only runs inspect the actual streams and
presentation clock. OpenCut discovers the adjacent `.render.json`. A report
must match the file fingerprint and decoded frame count before contributing
properties, ranges or timeline evidence. A segment sidecar cannot establish
master provenance. Supply the trusted definition explicitly to resolve
clips and check source-dependent revision keys. If the export used a delivery
profile, include the same `--profile` with `--definition` in audit, review,
contact sheet and verification commands. Pass the original parameters,
music selection and mix controls. Compilation may prepare required recipes.
No full picture render runs. A missing asset can prevent the whole
definition from resolving. Check the revision diagnostic and remaining
file-level results.

`evidence` separates the report, definition, resolved timeline and assets.
`verified` denotes matching evidence for that item. For a definition this
means equality of the resolved revision description, including dependencies,
rather than source text equality. `mismatched` means incompatible evidence,
`unverified` means a comparison without a proven revision, and `unavailable`
means no usable input. Treat offsets against an unverified or mismatched
definition as relative to that candidate. For an excerpt, use the existing
`--source-mapping` JSON with `clipId`, `projectStartFrame` and
`deliveryStartFrame`. This anchors a single continuous time shift for all
tracks. It does not verify an assembled revision.

To check a caption against a particular audio clip, add
`"captionLinks": [{"cueId":"line-1","clipId":"voice-1","toleranceMs":80}]`
to the audit options. Use the matching definition and render report.
`caption-audio-start` compares the declared caption start with the matched
audio clip start. Positive offsets mean the caption is late. Choose a clip
trimmed to the start of the line. This check cannot see rendered text or
detect speech within a clip. Missing or uncertain matches are inconclusive.
See [how to check a caption against dialogue](REVIEW.md#check-a-caption-against-dialogue)
for an audit options file and a filter for the JSON findings.

With verified definition evidence, `duplicate-audio` warns when multiple
unmuted, positive-volume clips use the same source path, source samples,
timeline sample boundaries and retiming. Different gains or fades still
count as a duplicate placement. The check excludes stem and vocal routes.
Review `affectedClips` before changing intentional layers.

All frame intervals are zero-based and end-exclusive. Boundary numbers
identify the first frame after a join. All fields in `checks.json` are
optional. For example,

```json
{
  "black": 5,
  "white": 250,
  "deviation": 2,
  "duplicate": 0.25,
  "freezeSeconds": 0.5,
  "cut": 35,
  "toleranceMs": 2,
  "maxSamplePeakDbfs": 0,
  "intentional": [{ "startFrame": 0, "endFrame": 12, "reason": "fade in" }],
  "visualEvents": [
    { "clipId": "bounce", "frame": 600, "name": "landing" },
    { "clipId": "click", "markerId": "button", "name": "press" }
  ]
}
```

- A native decoded frame index preserves timestamps and VFR durations.
  One additional streaming FFmpeg pass measures all visual checks together
  at 96×54 grayscale. Black and white use mean luminance on 0–255,
  uniformity uses standard deviation, and repeats use consecutive mean
  absolute differences. Three-frame runs or holds reaching the time
  threshold are flagged. VFR pacing changes, fades and minimalist graphics
  can generate warnings. Declared intentional spans and inferred static
  holds are marked skipped. Small moving details can disappear at this scale.
- The scan compares both sides of picture ranges, clip edges, transitions
  and supplied joins. A jump must exceed both the cut threshold and three
  times neighboring changes to be flagged as an isolated picture jump.
  Editorial edges permit hard cuts. Blank frames, possible duplicates,
  clock issues and single-sample mono steps above 0.5 deserve inspection.
  These checks cannot establish arbitrary shot order or semantic correctness.
- FFmpeg decodes audio once to temporary presentation-aligned mono float
  samples (about 192 kB/s at 48 kHz). Before downmixing, it measures
  integrated LUFS, sample peak in dBFS and silence below −60 dB for 300 ms.
  If audio is missing, only audible clips intersecting the delivery
  window after music selection can turn that warning into a failure.
  No true peak claim is made. End drift allows the larger of one frame or
  1024 samples plus 1 ms. Check both decoded and stream durations.
- For each eligible occurrence, the renderer’s audio graph reconstructs
  up to the first four seconds with trims, speed, gain, fades and resampling.
  The native FFT matcher searches ±150 ms. It requires RMS of at least
  0.001, correlation ≥0.72 and a lead of ≥0.08 over competing peaks outside
  the smaller of 2 ms and the configured tolerance. Near delivery edges,
  the reference moves inward to leave room to search in both directions.
  `referenceOffsetSamples` records the trim. Offsets still refer to cue
  onset. Insufficient search margin gives an inconclusive result.
  Positive offsets are late. The fractional frame offset uses
  the average delivery rate. Frame indices use nearest presentation times.
  A weak match can trigger local subtraction of other known clips, excluding
  the target ID and path. Inspect `initialMatch` and `secondaryMatch`.
  Nearby repeated references and ambiguous peaks remain inconclusive.
  Muted, out-of-window, sub-10 ms, shared tempo runs and processed bus
  clips can be skipped. Mastering and lossy audio can obscure a real cue.
  Roles come from authored tracks. Untagged cues count as other.
- Visual events compare scheduled audio with a delivery frame or project
  marker. `observedInImage: false` means the declared action still needs
  viewing. Listen for speech, masking and subjective mix quality.
- The native index has a 32 MiB response limit. The report limits picture
  spans and pacing details to 4096 each and reports omissions. Optional
  `--output` publishes a new directory with `index.json` and up to 100
  review marks, prioritizing failures. No media copies are created by audit.

### Focused review intent

Add either section to `--audit-options checks.json`. These are advisory checks,
not replacements for required layout assertions or export `--audio-checks`.
All ranges use delivery frames, start inclusive and end exclusive.

```json
{
  "layout": {
    "insets": { "left": 80, "right": 80, "bottom": 160 },
    "clipIds": ["logo"],
    "protectedRegions": [
      {
        "id": "face",
        "left": 300,
        "top": 120,
        "right": 680,
        "bottom": 600,
        "startFrame": 0,
        "endFrame": 180
      }
    ],
    "permittedOverlaps": [
      { "clipId": "logo", "regionId": "face", "startFrame": 60, "endFrame": 70 }
    ],
    "offscreen": [{ "clipId": "logo", "startFrame": 0, "endFrame": 10 }]
  },
  "audioReview": {
    "expectedSpeech": [
      {
        "id": "line",
        "startFrame": 0,
        "endFrame": 180,
        "thresholdDbfs": -45,
        "minimumSeconds": 0.4
      }
    ],
    "intentionalPauses": [{ "id": "beat", "startFrame": 90, "endFrame": 120 }]
  }
}
```

`layout: {}` checks authored text, burned captions and graphics; `clipIds`
adds media layers and solid `text.canvasFill` backgrounds. Supply `--definition` for geometry. Use cue IDs for
subtitles. Rectangles and insets (default zero) are in project canvas pixels.
`offscreen` excuses containment and clipping only. A permitted overlap excuses
only that object/region pair. `confirmed` means transformed bounds exceed the
safe area or text ink exceeds a clip boundary or the canvas in the supplied definition, not pixel
verification. Check `evidence.definition` for revision confidence. Obstruction
is `heuristic`: bounding boxes don't establish opacity or visibility. Missing
or mismatched object metadata gives `unavailable`, not a clean result.

Speech checks use the presentation-aligned decoded mono mix. Each uninterrupted
run strictly below the threshold (default −60 dBFS) for at least the minimum
(default 0.3 s) warns; `peakDbfs: null` means measured zero. Music can mask
missing speech. Pauses split runs and exempt silence, not other audio checks.
These declarations replace generic silence warnings only in their intervals.
Missing samples give `unavailable` rather than measured silence.

Findings include `classification`, `startFrame`, `endFrame`, `timestamp`,
`endTimestamp` and first-frame bounds or audio evidence. Confirmed and heuristic
findings are warnings; unavailable checks are inconclusive. Pass `previewArgs`
as separate arguments to `opencut` to generate a bounded delivery contact sheet
(use a fresh output name). For listening, use the `reviewWindow` or audit marks.

**Pending scheduled evidence:** real MP4 decoding and contact-sheet generation in
`video-audit.native.spec.ts`, and existing export checks in `cli-render-qa.native.spec.ts`.

### Audit automation

Read `auditVersion: 1`, `status`, `summary`, `coverage`, `evidence` and
`findings` from stdout. Progress uses stderr `audit-progress` records.
A file-only pass covers available media checks. Check `verifiedCues`
and `eligibleCues` before claiming a timeline match. Status priority is
fail, warning, inconclusive (including skipped checks), then pass.

| Outcome                                                                 | Normal exit | Strict exit |
| ----------------------------------------------------------------------- | ----------: | ----------: |
| Completed pass                                                          |           0 |           0 |
| Warning or insufficient evidence, including report or revision mismatch |           0 |           1 |
| Confirmed check failure                                                 |           1 |           1 |
| Invalid arguments                                                       |           2 |           2 |
| Operational failure, source change, missing tool or unreadable media    |           1 |           1 |
| SIGINT / SIGTERM                                                        |   130 / 143 |   130 / 143 |

A completed audit has a report on stdout even on exit 1. Without a report,
read stderr's error code, such as `INVALID_ARGUMENTS`, `MISSING_DEPENDENCY`,
`SOURCE_CHANGED` or `INVALID_PRESENTATION_CLOCK`. A decoder failure can
prevent indexing entirely. Never treat partial coverage as a pass.

See [recorded progress, clean and damaged audits, and verification results](DELIVERY-AUDIT-RESULTS.md)
for examples from synthetic exports.

## Post-export verification

See the [cutscene comparison and reproducible benchmarks](COMPETITIVE.md).

```sh
opencut verify export final.mp4 --against approved-preview.mp4 \
  --render-report final.mp4.render.json --timestamps 39.6 --expect-fps 60 \
  --audio-master approved-preview.mp4 --output final-verification
```

Add `--compact --json` for statuses, failed checks, the first visual warning,
timing errors, failed audio ranges and a path to the full report. The full
report includes preview and delivery fingerprints after successful indexing.
See [verification results](#verification-results) for exit codes and follow-up actions.

### Compare an exact rebuild

```sh
opencut verify export rebuilt.mp4 --rebuild-against delivered.mp4 --compact --json
```

This opt-in check decodes both MP4s in full. It can run by itself with
an optional `--output <new-directory>` for the complete report. Combine
it with `--against approved-preview.mp4 --output <new-directory>` to
also run the normal sampled preview checks. The two references can differ.

| Field under `rebuild`              | What it compares                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fileBytes.identical`              | File lengths and SHA-256 fingerprints.                                                                                                                     |
| `picture`                          | Frame count and a SHA-256 per decoded frame in its native pixel format, before display rotation.                                                           |
| `pictureTiming`                    | Every frame's presentation timestamp and duration as exact fractions of a second.                                                                          |
| `streamProperties`                 | Dimensions, format, display matrix (including flips), rotation, aspect, color, field order and audio track settings.                                       |
| `audio.content` and `audio.timing` | Encoded packets on each audio track and their clocks, including skip samples and padding. Two silent files have `audio: null` when both lack audio tracks. |

Different file bytes alone can pass. For example, H.264 supplemental
metadata may change while all decoded frames and AAC packets match.
Read `checks.rebuild.status` and the first mismatches in the report.
If `picture.passed` is true but `streamProperties.differences` includes
`displayMatrix`, check the orientation in a player. The same decoded
pixels can appear flipped. Omit `--compact` or open `report.json` in the
output directory to compare the expected and actual stream properties.
Missing frame timing, differing media or unsupported stream properties
fail the check. Use a single main video track with known pixel format and
no HDR metadata. The comparison does not cover chapters, subtitle tracks
or the editorial correctness of either cut.

### Scan the delivery

- `--scan-picture all` checks every delivery frame independently of the preview.
  Use `--scan-picture 60:150` for frames 60 through 149. Each scan accepts up
  to 28,800 frames, has a 120 second process timeout and collects at most
  16,588,800 bytes of grayscale samples. The existing clock check still
  indexes the full file. A late range can require decoding earlier frames.
  No new render or persistent scan cache is needed.
- A 32×18 grayscale mean of at most 5 on a 0–255 scale flags near-black.
  Consecutive mean absolute changes of at most 0.25 over at least half a
  second flag possible freezes. OpenCut measures elapsed time on the
  decoded frame clock. At 30 fps, 15 static frames meet the threshold even
  when the span starts partway through a second. Holds, titles and fades
  can be intentional.
  Small changes and slow motion may be missed. These are review findings.
  The first 32 spans include exclusive ends, with an omitted count and up to
  eight active clip and caption IDs each at span start when a timeline is
  available and start times align. Include at least half a second of overlap
  when splitting a suspected freeze across scans. See the
  [worked example](REVIEW.md#trace-a-flagged-span).
- With a distinct `--against` reference, possible freezes get a second
  check over the corresponding presentation times. OpenCut decodes the
  reference from the first to the last reported candidate, subject to the
  same frame, byte and timeout limits. `pictureScan.reviewFirst` lists
  delivery start frames where `referenceMotion.assessment` is
  `reference-moving`. These have a matching sample within four luma
  levels and mean reference change above 0.5. A peak change at most
  0.25 and all paired errors at most four give `matching-low-motion`.
  Other cases, including uncertain alignment or exceeded limits, are
  `inconclusive`. A matching title or hold still requires review.
- `--subtitle-file captions.vtt` or `--subtitle-file captions.srt` requires
  a matching full-timeline render report with caption text. OpenCut compares
  parsed cues in file order to the exported millisecond timing and text.
  The first mismatch identifies a one-based cue and field. This checks
  sidecar consistency. Inspect paired frames for burned-in appearance and
  listen to the audio for spoken wording.

The MP4 preview and delivery can use different resolutions and frame rates.
`--timestamps` accepts seconds, fractions, or clock times. OpenCut uses the
delivery frame displayed at the requested time and compares the preview
displayed at that frame's presentation time. `--frames` selects zero-based
delivery frames. The default samples up to eight positions across the shared
duration. A fingerprinted render report adds pairs just before and at internal
clip, caption, and picture-range boundaries. Add cut positions manually with
`--boundaries 120,300` or `--boundary-timestamps 39.6`.
Frame extraction uses bounded batches. Requests that land on the same frame
share an image. All requested times are retained in `requestedTimesSeconds`,
and overlapping boundaries retain their individual `events`.

OpenCut checks every decoded delivery frame's presentation timestamp against
the expected frame grid from time zero. It checks the preview start and
rounds its duration up to the next delivery frame when needed, as the renderer
does. Set `--expect-fps` to specify the intended rate. Otherwise, OpenCut uses
the render report's rate or checks the stream's reported rates against the
decoded frame clock. When a file matches a constant-rate grid, picture
pairing uses its exact frame times to avoid container timestamp rounding.

The new directory contains `report.json` and one side-by-side PNG per sample,
with the approved preview on the left. By default stdout contains the same
JSON. With `--compact`, stdout contains a summary and `path` points to the
full report. Both modes write the same evidence to disk.
Each sample's `presentation` records the export and preview frame indices and
their actual MP4 presentation times. A sample can be `shared-preview-time`,
`between-preview-frames-in-interpolated-shot`, or `unverified`. The second
status requires a matching delivery report that identifies the interpolation
recipe for that shot and timestamps that bracket the master sample. Off-grid
comparisons include the following preview frame and its PNG when available.
The report retains the original luma checks and exit status. `nearShotCut`
and `nearSubtitleChange` describe boundaries within one delivery frame.
Boundary checks link the frames immediately before and at the boundary.
To recover timeline evidence from retained recipe outputs, supply
`--definition edit.sequence.ts`. Repeat the original `--profile` and any
custom `--recipe-cache` used for delivery. OpenCut checks
the definition against the report's picture evidence before using it.
With `--definition`, OpenCut reads the adjacent report when you omit `--render-report`.

`timing` reports the absolute difference between start times as `startErrorSeconds`,
the expected delivery frame count and duration, and any first delivery
frame-clock mismatch with expected and actual times.
`--luma-tolerance` controls mean absolute per-frame luma error.
`--boundary-tolerance` controls the largest difference between the preview
and export's before-to-after luma change over an 8×8 grid. Both default to
4 on a 0–255 scale. Use `--size` to set the longest tile dimension (64–640).

Use `--audio-master` when delivery requires exact encoded audio reuse.
Re-encoding can produce different packets even when playback sounds the same.
OpenCut checks every encoded audio packet track by track. This check ignores
stream tags such as MP4 audio handler names. The report gives separate
verdicts for packet content and timing, with the first differing
packet and both presentation times in seconds. Timing compares presentation
timestamps, decode timestamps, and packet durations as exact fractions.
It also compares decoder skip samples and discard padding. Matching packet
bytes with shifted timestamps fail the timing check.

### Decoded audio checks

For an intentional mix change, add `--audio-checks checks.json`. Use
`--against` to select the approved picture comparison. This example checks
the silent portion left by the score removal and the placement of the
opening dialogue and embedded end-card sound.

```sh
opencut verify export final.mp4 --against scored-review.mp4 \
  --audio-checks checks.json --output final-verification --json
```

```json
{
  "silence": [{ "start": "00:02.1", "end": "00:06.9" }],
  "match": [
    { "start": 0, "end": 2, "reference": "opening.wav" },
    { "start": 8, "end": 9, "reference": "end-card.mp4", "sourceStart": 0.25 }
  ]
}
```

Use a regular JSON file up to 1 MiB. Declare 1 to 128 ranges across `silence`, `level` and `match`. For example,
`{"level":[{"start":0.2,"end":1.8,"minPeakDbfs":-45,"maxPeakDbfs":-1}]}`
requires a decoded peak across all channels at or above −45 and below −1
dBFS. Defaults are −60 and 0. A single peak can satisfy the minimum. Use
short ranges for suspected dropouts and `match` for specific dialogue.
A ceiling violation signals possible clipping. This measures sample peaks,
not intersample true peak or audible distortion.

Use nonnegative seconds, clock times, or exact fraction strings for `start`, `end`, and `sourceStart`.
`start` and `end` are positions in the finished MP4 from time zero. OpenCut
rounds both to the nearest sample and excludes the end sample.

Each `match` needs a local `reference` asset or stem. Relative paths start
from the directory of the JSON file. `sourceStart` defaults to zero and is
measured from the reference's picture start for a video or audio start for
a stem. OpenCut resamples the reference to the export's sample rate before
taking the requested passage. Use a processed stem when the retained audio
has effects or speed changes that substantially change its waveform.

The checks use the default audio stream. Silence measures the peak in every
channel independently. Use the interior of music-only ranges if AAC ringing
or a fade can cross an edit. Passage matching compares mono waveforms on the
export's sample grid, allows level differences, and needs at least −60 dBFS
RMS of varying signal.

| Optional field               | Default | Accepted values                                         |
| ---------------------------- | ------: | ------------------------------------------------------- |
| `silence[].peakDbfs`         |     −60 | −180 to 0 dBFS per channel                              |
| `level[].minPeakDbfs`        |     −60 | −180 to 0 dBFS, inclusive lower bound                   |
| `level[].maxPeakDbfs`        |       0 | −180 to 0 dBFS, exclusive upper bound above the minimum |
| `match[].minimumCorrelation` |    0.85 | 0.01 to 1, where 1 is a perfect waveform match          |
| `match[].searchMs`           |      50 | 0 to 250 ms on either side of the target                |
| `match[].timingToleranceMs`  |       1 | 0 to `searchMs`                                         |

Read `decodedAudio.results` for each range's reason and measurements.
Silence reports `channelPeaks` and uses `peakDbfs: null` for a zero peak.
For passage checks, `signalMatched` confirms a waveform match and
`matchedWithinTolerance` also requires the timing to pass. A positive
`offsetSamples` or `offsetMilliseconds` means the passage is late. The
reason distinguishes a timing shift, a missing or quiet signal, a waveform
mismatch, and an unavailable range. Split long ranges if a decoded window
exceeds 64 MiB. Listen to the export to assess intelligibility and mix balance.

### Verification results

Read `status` before acting on a nonzero exit. A failed check takes
priority over review findings. If the command exits before publishing a
report, inspect stderr for input errors such as a mismatched render report.

| Status            | Exit | Next step                                                                                    |
| ----------------- | ---- | -------------------------------------------------------------------------------------------- |
| `passed`          | 0    | Confirm that the requested checks cover the delivery brief.                                  |
| `review-required` | 1    | Inspect flagged pairs or scan spans. Decide whether the effect was intentional.              |
| `failed`          | 1    | Inspect the failing checks, correct the input or edit, then verify again in a new directory. |

Only `passed` sets `ok: true`. The compact summary's `failed` array lists
hard failures. It can be empty on exit 1 when review is required.

- With `--rebuild-against` alone, `checks` contains only `rebuild`.
  When indexing or decoding fails, read `checks.rebuild.message`. The
  detailed `rebuild` object may be absent. Add `--against` and `--output`
  for the preview checks below.
- `checks.decode`, `frameTiming` and `geometry` describe the files and clocks.
  The full report's `checks.decode.inputs` identifies which file failed.
- `checks.visual` compares sampled pairs. The compact summary includes
  `firstVisualWarning` when available. A scan can independently require
  review even when every pair passes.
- `checks.pictureScan` and `checks.subtitles` appear only when requested.
  Read `pictureScan.findings` for `near-black` and `possible-freeze` spans.
  If `pictureScan.omitted` is positive, repeat the scan on shorter ranges.
  Scan findings do not automatically add PNGs. Use `--frames` to request them.
  A cue mismatch provides `checks.subtitles.cue` (one-based) and `reason`
  (`extra`, `missing`, `start`, `end` or `text`).
- `checks.aacPayload` and `checks.aacTiming` report `not-requested` without
  `--audio-master`. The same applies to `checks.decodedAudio` without
  `--audio-checks`. Each `audioFailures[].index` points into the full report's
  zero-based `decodedAudio.results` array, grouped by `silence`, `level`,
  then `match`. A level failure reports `signal-below-floor` or
  `sample-peak-at-or-above-ceiling`.

Checks blocked by an earlier failure report `not-run`. Visual warnings
include the measured difference, threshold,
presentation time, and absolute paths to the paired images. For a boundary,
the paths point to the pairs immediately before and at the boundary. Check
both pairs when an interpolation frame changes motion near a correctly
timed caption.

## Reuse picture between exports

```sh
opencut render edit.sequence.ts --picture-cache ./render-cache -o first.mp4
# Edit the definition, then pass the same cache directory.
opencut render edit.sequence.ts --picture-cache ./render-cache -o revision.mp4
```

The picture cache uses the FFV1 encoder in FFmpeg to store lossless composited
picture in color-tagged Matroska on the project frame grid. Shots, overlays, subtitles and transitions
set the range boundaries. A range can move to a different timeline frame and
reuse its picture if its source samples and visual layers stay the same.
Edits to visual sources, framing, grades, captions and transitions rebuild
the ranges they affect. Audio edits reuse picture for ranges that are
independent of the changed audio. Ranges with [audio-dependent graphics](GRAPHICS.md#audio-dependent-graphics)
rebuild when their analysis inputs change. With Professional Dialogue Mix
enabled, mixed-source graphics also depend on `--audio-channels`,
`--audio-rate`, and `--audio-bitrate`. Each export mixes audio on the
current timeline and encodes an MP4 at the requested output frame rate.
The [recipe cache](#media-recipes) stores upstream processing such as frame
interpolation.

To inspect a revision without populating the cache, run
`opencut render plan edit.sequence.ts -o revised.mp4 --picture-cache ./render-cache --json`.
The `pictureCacheSummary` groups adjacent rebuild ranges by reason.
`verifiedPercent` weights verified picture hits by project frames.
`scheduledFrames` counts duplicates scheduled in this job separately.
For a blocked plan, the summary still describes cache state. Check
`deliveryWork` for what can actually run.

Save the plan before editing. Compare it with the revised plan to see
which dependencies changed for each range that needs rebuilding.

```sh
opencut render plan edit.sequence.ts -o revised.mp4 --picture-cache ./render-cache --json > before.json
opencut render plan edit.sequence.ts -o revised.mp4 --picture-cache ./render-cache --against before.json --json
```

`pictureChanges` compares ordered layers for matching frame intervals.
A changed clock or range boundary prevents direct comparison. An empty
`changes` list means no tracked difference was found. The cache entry can
still be missing or invalid. The previous plan is diagnostic input only
and cannot authorize reuse. Pass the full plan JSON (up to 64 MiB).

For example, a 100-frame plan with 60 verified frames, 10 scheduled
duplicates and 30 frames to rebuild reports `verifiedPercent: 60`.
If the plan can run, `deliveryWork.picture.reusedFrames` is 70. Even
with 100% verified picture, check `deliveryWork.videoEncoding` and
`deliveryWork.audio` for remaining work.

- `pictureRanges` uses half-open project frames, not resampled delivery frames.
  `reason` distinguishes a verified hit, work already scheduled earlier, a
  missing or invalid entry and an unresolved recipe. For `status: "reuse"`,
  `verified-cache-entry` means the range is already on disk.
  `scheduled-earlier-range` means the same plan schedules an identical
  range for composition. A miss alone is not evidence of a file change. Compare `dependencies.settingsKey`
  (backend, canvas, composition clock, output geometry, background and groups),
  `compositionKey` and the ordered `layers` with the previous plan. A layer's
  `sourceKey` identifies its bound input; `layerKey` also reflects transforms
  and local sample positions. IDs are labels, not cache keys. With
  `--revision-evidence`, `revisionEvidence.timeline.picture` also records
  `assetId` and the bound `graphicKey` (the graphic layer's `sourceKey`).
- Join `assetId` to `pictureInputs` for captured graphic entry files, imports,
  fonts and declared resources. Bundled inputs use `sha256` digests and
  `runtimeKey` hashes sorted runtime and installed package digests. External
  scripts and resources use filesystem `identity` values. Their `runtimeKey`
  reflects the configured interpreter path and file identity. Embedded text fonts have
  a `fontKey`; saved picture versions remain reusable for identical rasters. Installed font fallback is covered by rasterized pixels.
  `sampledAssets` links media-frame aliases to source IDs. Join media IDs to
  `recipes` for generated artifacts and step keys. `recipeAssets` on a range
  lists outputs still needed before its final key can be known.
- Every overlapping layer and both transition handles contribute, including
  handles outside the ordinary placement. `shutter` samples are clipped at
  placement boundaries. Without safe per-sample bounds, `conservativeReason`
  identifies whole-provider, sampled-media or audio-analysis dependencies:
  changing such an input invalidates **all consuming partitions**, not just
  the frame at the edit. A declared hold is not a dependency exemption.
- `deliveryWork.picture` counts planned `generatedFrames` and `reusedFrames`
  (including earlier scheduled work). Pending recipes are conservative. Check
  `videoEncoding`, `audio` and `mux` separately: zero generated frames still
  normally requires encoding and muxing. A verified saved picture or approved
  audio can instead be copied. Blocked deliveries schedule no work.

Add `--picture-workers 2` to build independent cached ranges in parallel.
OpenCut accepts one to four workers and limits the active count using the
native memory budget and available CPU cores. The default is one worker.
Ranges can composite in parallel while requests to the shared browser
renderer run one at a time. See [render progress](#encoder-selection-and-render-progress)
for the per-range counters.

Render prints `Picture [start, end): reused` or `rendered` for each range.
With `--json`, `pictureRanges` contains `startFrame`, `endFrame` and `status`.
Reports include `pictureFrameRate` and `pictureStartFrame` whenever ranges
are present, including bounded rendering without a persistent cache. Ranges
use zero-based project frames with an exclusive end.

Use a private local cache directory with room for lossless video. Cache files
are kept under `picture-v1` until removed. Stop active renders before clearing
the cache. The first render can take longer while it populates the cache.
For eligible MP4 and MOV footage, cache misses can seek into the source.
Standard exports also check for a safe seek when a cut starts at least ten
seconds into the source. OpenCut falls back to sequential decoding if it
cannot verify that the seek preserves frame selection.

### Audio-only revisions

Use a saved picture version when you plan to keep the picture cache. Keep
the render JSON and the absolute path to that cache. You can also keep the
MP4 with its render report by [capturing revision evidence](#replace-audio-using-an-existing-export).

```sh
cache="$PWD/render-cache"
opencut render edit.sequence.ts -o approved.mp4 --picture-cache "$cache" \
  --picture-version save
```

After revising music, effects or dialogue, read `pictureVersion.id` from the
report. Plan the new export with the same cache and video settings.

```sh
id=$(jq -er '.pictureVersion.id' approved.mp4.render.json)
opencut render plan edit.sequence.ts -o revised.mp4 --picture-cache "$cache" \
  --picture-version "$id" --json > revision.plan.json &&
opencut render edit.sequence.ts -o revised.mp4 --picture-cache "$cache" \
  --picture-version "$id"
```

A successful plan reports `savedPicture.status: "reuse"`. The render copies
the verified video packets, mixes new audio, and reports
`pictureVersion.status: "reused"`. To compare the encoded video payloads,
run the same packet hash command for each MP4 and compare the SHA-256 values.

```sh
ffmpeg -v error -i approved.mp4 -map 0:v:0 -c:v copy -f hash -hash sha256 -
ffmpeg -v error -i revised.mp4 -map 0:v:0 -c:v copy -f hash -hash sha256 -
```

If the plan reports `savedPicture.status: "blocked"`, inspect its reason.
For a missing or invalid entry, restore the original cache or plan and
render with `--picture-version save`, then keep the new ID. Use
`--picture-version save` after changes to burned-in subtitles, audio-driven
graphics, other visual layers, or video export settings. Check
`pictureRanges` in the new plan for the lossless ranges that can still be
reused. The new encoded picture covers the whole export.

### Local picture revisions

Choose the approved MP4 with `--picture-from`. OpenCut finds the adjacent
`<export>.mp4.render.json` and inherits its delivery settings. You can
also select a saved report with `--render-report`. Keep the MP4 and report
together when copying a delivery. If you rename the pair, name the sidecar
`<new-name>.mp4.render.json`.

When the adjacent report is missing, OpenCut looks for a matching byte count
and SHA-256 in `*.render.json` files beside the baseline MP4 and the revised
definition. Repeat `--render-report-dir <directory>` to include other
delivery directories. The search covers the named directories directly.
`baselineReport` identifies the report and discovery method. The recorded
output path can refer to the old location. All reuse checks still apply.
Identical copies of the same evidence count as one match. Choose a report
explicitly if matching reports contain different revision evidence.

If the report contains
`revisionEvidenceUnavailable`, run a full `render` from the revised definition
to a new path.
Set the frame rate in the definition and leave `--fps` unset when rendering
the baseline for a local picture revision. An optional
`--keyframe-interval <frames>` on a full render sets the maximum distance
between keyframes. Software encoders use closed groups at the chosen
interval, which gives later edits more independent starting points.

```sh
opencut render edit.sequence.ts -o approved.mp4
opencut render revised.sequence.ts -o revised.mp4 --picture-from approved.mp4 --preflight --json
opencut render revised.sequence.ts -o revised.mp4 --picture-from approved.mp4 --fallback
opencut preview contact-sheet revised.mp4 --render-report revised.mp4.render.json \
  --around cuts,captions,picture --from 350 --to 645 --output revision-qa.png
```

Preflight is read-only. It shows the changed frames, the expanded ranges
to encode, the baseline ranges eligible for packet copy, the estimated
bytes reused, and the audio decision. `checks` lists the checks that
passed, failed, or were skipped. `pendingChecks` lists what still needs
the actual encoded or copied segments, joined picture, and final delivery.
`rangeEvidence` explains each encode or copy decision.
`eligible` means OpenCut can attempt the revision. Ranges are half-open.
To change only an opening title in a long React graphic, pass the title as
a [scoped placement prop](GRAPHICS.md#frame-scoped-react-props). The
baseline and candidate reports track those spans separately. An edit to
component code or a shared resource invalidates each span that uses it.
An insertion or deletion can reuse closed groups of encoded frames whose
composited inputs match at the new position. A moved `copyRanges` entry
reports its baseline `sourceStartFrame` and the revised `startFrame` and
`endFrame`. When the timeline duration changes, `shiftedReuseEvidence`
indicates whether the baseline report contains picture partitions. If it is
`false`, OpenCut can still verify groups at their original positions. A
new baseline render report enables shifted reuse on subsequent revisions.
The preflight uses existing recipe cache entries. Run without `--preflight`
to process missing recipes. An equivalent mix keeps the approved AAC packets.
A changed mix runs through the normal audio renderer and alignment check.
During rendering, OpenCut copies the verified baseline to private scratch and
uses that copy for packet reads. It rechecks the baseline and the verified
delivery stage before publication.
Preflight checks rendered text as well as authored text. A font fallback
can change the rendered pixels, and a report that predates text raster
evidence can require those ranges to be encoded again during a picture edit.
The result includes decoded checksums on either side of each join.
Use its report with `preview contact-sheet` to sample cuts, captions, and
splice joins in the exported MP4. Set `--from` and `--to` around the part
of your export you want to check.

#### Recover from a failed revision

A blocked preflight reports `status: "blocked"` and lists the reasons. With
`--json`, a failure during rendering reports `event: "picture-revision-failed"`
and includes the original preflight results. Both exit with status 1.

For a timestamp failure, read `timing.stage` to see whether the error
occurred in a `segment`, at the `join`, or during `delivery`, including
when OpenCut renders new audio. `timing.frame` is the zero-based frame in
the full timeline. `timing.segment`, when present, gives the affected
half-open frame range. `timing.timestamp` gives the expected and measured
values and their units. A segment's timestamps are relative to that segment.

Run the revision with `--fallback` to allow a full picture render when
local reuse is blocked or a splice fails verification. The report explains
why the full render was needed. When the baseline fingerprint, timeline,
and mix checks allow audio reuse, OpenCut copies the original AAC and
verifies its payloads and timestamps. When no compatible report can be found,
`--fallback` uses default delivery settings and renders the audio from the
current definition. Every completed fallback writes a fresh report.

For a failure reported without `--fallback`, the `fallback` field offers a
standalone full render. If you saved the error JSON as `revision-error.json`,
print the command from it.

```sh
jq -r '.fallback' revision-error.json
```

Run the printed command from the same working directory so relative input
paths still resolve. It carries over the project options and any settings
available from the baseline report. If the requested MP4 or report path is
occupied, including by a dangling symlink, the command selects a new path
beside it.
Keep the newly written MP4 and report together for the next revision.

### Vertical 4K60 delivery

Copy [vertical-4k60.sequence.ts](../examples/video/vertical-4k60.sequence.ts) into
your project. Save the inputs in `vertical.params.json`. Media paths are
relative to the definition. This example uses 600 frames for 10 seconds,
and shows a step card from two to four seconds.

```json
{
  "picture": "edited-reel.mp4",
  "frames": 600,
  "stepCards": [{ "at": 120, "duration": 120, "text": "Step 1 · Prep" }]
}
```

The definition sets the 2160 × 3840 canvas and the 60 fps frame grid. Add
`"soundtrack": "mixed.wav"` to use an externally edited soundtrack that
starts with the picture and covers the same duration. OpenCut uses the
video's embedded audio when `soundtrack` is omitted.

```sh
opencut render vertical-4k60.sequence.ts --params vertical.params.json \
  --output vertical.mp4 --codec hevc --encoder software --keyframe-interval 120 \
  --json
```

## React and SVG graphics

Register and place React/Anime.js clips in the `.sequence.ts` project by editing
its `assets` and `tracks`. Set declared asset `props` as parameter defaults
and override them on individual clips. See the
[Anime.js authoring and rendering workflow](GRAPHICS.md#animejs-motion-graphics).

Use `timeline edit-graphic` to apply a data-only edit and write a new
definition beside the original. The new definition resolves the selected
`--params` variant and keeps the TSX and media paths editable. Choose a
filename that is available in the same directory.

For a local copy of the [Tideline example](../examples/motion/tideline/tideline.sequence.ts),
save this as `graphic-edit.json` to split the overlay at project frame 154.

```json
{ "operation": "split", "clip": "tideline-overlay", "at": 154 }
```

```sh
opencut timeline edit-graphic tideline.sequence.ts --edit graphic-edit.json --output tideline-split.sequence.ts --json
```

Use clip and asset IDs from the authored definition or timeline inspection.
All times are whole project frames. For `change`, `sourceOut` is exclusive
and `props` replaces the placement's overrides. Use one edit per JSON file.

| Operation   | Fields                                                                                                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import`    | `at`, `duration`, `options` (set `seed` and `parameters` here), `props` defaults, optional `resources`. Supply `--component PATH` pointing to a TSX or JSX component under the definition directory. |
| `add`       | `asset`, `at`. Places the registered composition on a new video track.                                                                                                                               |
| `change`    | `clip`, `at`, `sourceIn`, `sourceOut`, `props`. Move, trim within the current source range, or replace per-clip overrides.                                                                           |
| `duplicate` | `clip`, `at`. Copies the placement onto the same track with the same source window and parameters.                                                                                                   |
| `split`     | `clip`, `at`. Splits at an interior project frame that leaves any attached transition whole.                                                                                                         |

Use the regular `validate`, `preview` and `render` commands for
[graphics definitions](GRAPHICS.md). `validate --json` reports the optional
browser status for React assets. `doctor --json` reports the pinned Anime.js
version, graphics availability, and the browser setup command. `--picture-cache` retains reusable
graphic source frames.

## External graphics

`validate --json` lists external scripts in `executableGraphics`. Validation
alone cannot confirm that the interpreter can draw a frame. For a trusted
project, run a [single-frame smoke test](GRAPHICS.md#external-frame-renderers)
with `OPENCUT_FRAME_RUNTIME` set to the absolute interpreter path. Use the
same setting for `preview --watch --ui` and `render`. External graphics
do not require Chromium.

## Review an exact export

```sh
opencut review export approved.mp4 --marks marks.json --output export-review
opencut review export final.mp4 --definition edit.sequence.ts \
  --render-report final.mp4.render.json --marks marks.json --output dialogue-review
opencut review notes approved.mp4 --notes review-notes.json --json
opencut review notes approved.mp4 --notes review-notes.json --against revised.mp4 --json
```

Open `export-review/index.html` to play a byte-for-byte copy of the entire
export. The review directory works offline and can be moved together.
The browser needs playback support for the MP4's codecs. Select a checkpoint
to jump to its start, or turn on **Loop range**. You can edit the start and
end in seconds to record feedback for a different range.

```json
[{ "name": "Question and reply", "start": 27, "end": 31 }]
```

Open **Compare local versions and mixes** to [compare two exports or audition
alternate audio](REVIEW.md#compare-versions-and-mixes-offline). The exported
MP4 (A) controls playback, seeking and looping. Reference video B is muted.
The browser corrects playback drift and catches B up to the last position
after rapid paused seeks. Allow both pictures to settle before comparing.
If B ends first, its picture disappears until you seek back into its range.
For frame-exact checks, use [contact sheets](#frame-targeted-contact-sheets).

Local comparison files stay in the browser tab. They are absent from the
review directory and downloaded notes. Reloading clears the selections.
The subtitle and source readouts always describe A. To add a note against
A's fingerprint, select A and a bundled audio source.

Supply the delivered edit with `--definition` to review the original camera
audio and the active audio clips routed as dialogue. Use the original render
parameters and mix settings when they were supplied on the command line.
OpenCut looks for the adjacent render report by default. The page shows the
timeline clock, active subtitles, and original camera path and source time.
Choose **Original location audio**, **Cleaned dialogue**, or **Final exported
mix** while playing or looping. The source auditions follow the export
clock. The final mix plays from the exact MP4 and includes the delivery's
music ducking and mastering.

The technical evidence identifies verified placements. A separately
processed dialogue file can have a verified timeline placement and an
unverified match to the original recording clock. To explicitly align a
camera clip and a dialogue clip, add `--source-mapping mapping.json`.
Use the clip IDs and a matching project and delivery frame at the start of
the alignment. Both frame numbers use the definition's frame grid.

```json
{
  "clipId": "camera-take",
  "projectStartFrame": 810,
  "deliveryStartFrame": 810,
  "dialogueClipId": "clean-take"
}
```

The page labels that correspondence as editor-supplied. Choose the end of
your loop after the reply and the music return so both are audible.

After watching or listening, add a note and click **Download notes** before
closing the page. The notes record the export fingerprint, time range,
feedback, and what the reviewer checked. New listening notes also record the
selected audio source. `review notes` verifies the
fingerprint against the supplied MP4. With `--against`, matching MP4
fingerprints keep the notes `current`, even if an adjacent report is stale.

For different exports, OpenCut compares audio packet contents and timing
across the full export. It uses a matching candidate report to find changed
or re-encoded picture ranges when the report identifies the original MP4 as
its revision baseline. A missing, stale, or malformed adjacent report leaves
the picture check unverified and the audio check still runs.

Use `--candidate-report` to select a report stored elsewhere. OpenCut always
validates an explicitly selected report and reports an error if it is invalid
or belongs to another MP4.

Viewing notes marked `needs-review` cover changed, re-encoded, or unverified
picture. Listening notes need another check if audio differs or the revised
export ends before the note's range does.

## Compare saved definitions and restore selected clips

```sh
opencut review edit.sequence.ts --semantic --against approved.sequence.ts --json > comparison.json
```

This evaluates both definitions (including optional `--params` and
`--against-params`) and checks the declared timelines without opening media or
rendering. It compares declarations and resolves asset paths relative to each
snapshot, without comparing file contents at unchanged paths. Graphics sampling
changed assets through `mediaFrames` are included in the affected intervals.
`changes` lists grouped before/after values and half-open frame ranges on each
version's own grid. `shift-only` means movement without a trim or content edit;
`downstreamOf` identifies changed named anchors for propagated shifts. Without
named constraints, `possibleDownstreamOf` lists earlier additions, removals or duration edits
consistent with the displacement, not proof of causality. Anonymous clips are
paired by timeline order and marked `uncertain`. Project-wide settings use the full
range. `reviewBefore` and `reviewAfter` include participating dissolve windows.
If a version exceeds the renderer’s 1,200-second or frame-rate limits, `marks`
is empty and `marksUnavailableReason` explains why. Otherwise paired `marks` use exact seconds, split at 30 seconds; a missing
side uses nearby context, not a claimed match. Save the nonempty `marks` array
as `marks.json` for the review command below. These marks never authorize
encoded-picture reuse.

To restore the outro, copy only its complete object from `patch` into a JSON
array in `restore.json`. Inspect the expected placement, previous placement
and asset definitions before applying:

```sh
opencut review edit.sequence.ts --semantic --against approved.sequence.ts --restore restore.json --output restored.sequence.ts
```

Use sibling definitions and a new sibling output. Restore writes an evaluated
snapshot, not a rewrite of TypeScript logic. Only matched clips with explicit
IDs on the same track and grid and compatible timing constraints are eligible.
The operation restores the whole clip, including placement. Changes that would
replace a shared asset for another clip are not offered. The command recomputes
selected operations against both inputs and rejects stale, ambiguous or edited
operations before publishing anything. Other clips retain their current edits.
Media availability and rendered output still need separate verification.

### Outro evaluation

The local synthetic 2160 × 3840, 60 fps fixture has 3,710 frames (61.83 s
rounded). Replacing the `ending` source yielded one `outro` change and paired
review ranges `[3540, 3710)` (59 to 371/6 seconds), with zero unchanged clips
flagged. Final-export verification time was not measured. Actual comparison
previews, clean versus revised exports, external compatibility, end-to-end and
exhaustive checks remain outstanding scheduled-CI evidence.

## Review a revision

```zsh
opencut review edit.sequence.ts --against approved.sequence.ts --marks marks.json --output review
opencut review edit.sequence.ts --against approved.mp4 --render-report approved.mp4.render.json --output changes --json
```

Open `index.html` to play both versions together and switch between their audio.
The directory also contains separate portrait or landscape MP4s with the
version and source position burned in, plus `index.json` for automation. Each
selection is limited to 30 seconds. The check list records what OpenCut
verified, and listening and viewing start as pending.

Review marks use a name and an inclusive start and exclusive end in seconds.
Use decimal seconds, a clock time, or a fraction. Review renders round the
start down and the end up to show the whole selection.

```json
[
  { "name": "opening", "start": 0, "end": 4 },
  { "name": "reveal", "start": "30.5", "end": "38.1" },
  {
    "name": "ending",
    "start": "38.1",
    "end": "47.4",
    "candidate": { "start": "38.1", "end": "47.9" }
  }
]
```

Use `candidate` for a different selection on the revised timeline. With more
than one candidate, use `candidates` to give specific selections by ID
(`after-1`, `after-2`, in CLI order). For reusable notes, pass `--notes notes.json`
with an array such as
`[{"range":"ending","text":"Check the hand gesture before the cut."}]`.
Notes can also have a source `timestamp` and version ID (`before` or an
`after-N` ID). Keep the notes file for the next revision.

When both versions provide compatible timeline evidence, the index identifies
picture and audio changes by frame range. A TypeScript definition provides
evidence from its compiled timeline. For an MP4, supply the matching
delivery report. Use `--render-report` for the baseline
and `--candidate-report` for the first candidate. An MP4 needs a constant
frame rate and a zero video start time.

An edit to an audible [shared effects bus](AUDIO_MIX.md#shared-track-effects)
or one of its inputs can flag audio across the entire project. A reverb tail
can continue after the clip ends. The reported range covers where the mix
may differ, even if much of it sounds identical. To listen around one cut,
supply marks covering the cut and the decay that follows it.

If you leave out the marks, OpenCut selects changed ranges and adds half a
second of context on either side when available. Use explicit marks when
either version lacks compatible evidence. Check any pair flagged for manual
alignment before judging timing. For a TypeScript input, `--quality` overrides
the report’s default for both change detection and preview rendering. A
subtitle-free report keeps subtitles out of those previews.

```zsh
opencut review edit.sequence.ts --against baseline.sequence.ts --marks marks.json \
  --music-candidate music-a --music-option music-b --music-loudness matched \
  --output music-review
```

Add `--candidate other.sequence.ts` to compare another definition in the same
review directory. With `--music-loudness authored`, audio plays at authored
settings. Matched comparisons use TypeScript candidates and the same
`musicComparison` group across definitions with music. Use `--against-music`
to select the baseline’s track when it is a definition. The matcher uses
the full candidate pool to set the target for the selected track, so a change
to an unselected track can affect the comparison. The index records whether
voice settings match and whether loudness could be measured.

A matched comparison can use an MP4 baseline if its verified report has no
active clips from tracks tagged as music. Tag music tracks with `audioRole: 'music'` so
OpenCut can identify their role in the report.

### Compare a delivered shot with its sources

```sh
opencut review approved.mp4 --source-comparison --definition edit.sequence.ts \
  --timestamp 9.2 --source-clip hat --render-report approved.mp4.render.json \
  --output source-review --json
```

Open `source-review/index.html` to play the original at the delivery
crop and scale, the processed source, and the delivered picture. When
recipes only shift the source clock, the original panel keeps the
authored rate and applies the trim offset before sampling. The
JSON includes source stream dimensions, frame rate, codec and bitrate
when available. Use `--from` and `--to` for an exclusive project-frame
range within one shot, up to 20 seconds. Still-image reviews show the entire
original photo, the original at the matched crop and placement, and the
actual decoded delivery frame at the timestamp or first frame of the range.
The review labels the photo filename, timeline time, and MP4 frame. Open it
in a color-managed browser to view an embedded profile on the source.
Use `--size 3840` to retain the decoded frame's resolution on a 4K portrait
delivery.
When a report is missing or stale,
supply `--source-mapping <mapping.json>` with `clipId`,
`projectStartFrame`, and `deliveryStartFrame`. These reviews label the
editor-supplied correspondence as unverified.

## Replace audio using an existing export

```zsh
opencut render edit.sequence.ts --output approved.mp4
opencut remix revised.sequence.ts --picture-from approved.mp4 --output revised.mp4 --preflight --json
opencut remix revised.sequence.ts --picture-from approved.mp4 --output revised.mp4
```

The report captures visual dependencies and output settings together with
the encoded video packet and timing hashes. `remix` inherits the video's
delivery settings from that report. It compares the new timeline and
verifies the source MP4 before muxing a new audio mix with the original
video packets. Keep the compiled visual inputs available for comparison.
The original picture cache is optional. The output is checked for packet
identity, frame timing and audio alignment before publication.
Pass `--music-candidate` or `--mix-settings` when changing the mix without
editing the definition.

`--preflight` prints `status: "reuse"` or `status: "blocked"` without writing
a delivery. A blocked decision exits with status 1 and lists the checks
performed and any affected picture ranges. A successful remix reports
the baseline and packet hash in `pictureReuse`. Keep the new MP4 and render
report together to use them for the next revision.

Use a [saved picture version](#audio-only-revisions)
if you already have one. For a legacy render without compatible evidence,
run `render` explicitly and save the new report. A picture cache can reuse
compatible lossless ranges during that render.

## Merge timeline definitions

Use `timeline merge` to combine two versions of one `.sequence.ts` file.
For a branch, fetch it first. For an offline review, supply the common
starting file and the other person's version. Both forms require Git.

```sh
opencut timeline merge cut.sequence.ts --branch origin/peer --dry-run --json
opencut timeline merge cut.sequence.ts --base base.sequence.ts --incoming peer.sequence.ts --output review.sequence.ts
```

The first form uses the same path at the unique Git merge base and incoming
commit. Both use your current local file, including uncommitted changes.
Each UTF-8 source can be up to 256 KiB. JSON includes SHA-256 hashes of all
three inputs. Conflicts return exit 1 and a three-way diff with markers.
With `--json`, read `conflicts` and `text` even on exit 1. A conflict
leaves the output path untouched. A clean `--dry-run` returns the merged
text. A clean `--output` writes a new file and refuses to overwrite an
existing one. The command checks TypeScript syntax without loading
the project. It never stages files or contacts a collaborator. Review all
incoming code before compiling, including imports. Resolve dependencies and
media separately. Check the combined timeline for overlapping or missing edits.

## Patch a timeline

```zsh
opencut timeline patch edit.sequence.ts --edit changes.json --dry-run --json
opencut timeline patch edit.sequence.ts --edit changes.json --output revised.sequence.ts --json
```

For audio, `{"operations":[{"operation":"audio-effects","id":"voice-take","effects":[{"type":"eq","frequency":2500,"q":1.2,"db":2}]}]}` replaces a clip chain. Send an empty array to clear it. Use `bus-effects` with an existing bus ID and a nonempty array to replace the chain on every member. Both operations report the full mix as the review range because dynamics and tails can affect later audio.

The JSON contains an ordered list of operations. All positions are project
frames, and all end positions are exclusive.

```json
{
  "operations": [
    {
      "operation": "caption",
      "id": "opening-caption",
      "text": "A little sparkle",
      "start": 10,
      "end": 76
    },
    { "operation": "graphic", "id": "story-glitter", "at": 317 },
    {
      "operation": "trim",
      "id": "closing-duo",
      "sourceOut": 142,
      "placement": "ripple"
    },
    {
      "operation": "replace-source",
      "id": "hat",
      "asset": "sharp-take",
      "sourceIn": 90,
      "audio": "mute"
    }
  ]
}
```

`caption` can change text, timing, or both. Changing text clears old
word-level highlights and reports that change. `graphic` changes a graphic
placement's start while keeping its source trim. `trim` changes the in or out
point of timed media. With `keep`, later placements retain their starts.
With `ripple`, clips and captions starting at or after the edited clip's old
end move by the duration change, including on other tracks. A clip or
caption already in progress at that boundary keeps its timing. Transitions
are resolved against the resulting clip edges, and a declared canvas
duration changes with the ripple. Detached audio can retain its padded tail
when trimmed. Source availability reports the end of the decoded audio.

`replace-source` selects a declared timed video asset and keeps the
placement length, speed, crop and transform. The in-point may be a project
frame number or an exact rational time. Dry-run checks bounds and any
transition handles against the new source. It reports the retained crop
and separate overlapping audio clips from the original asset. Use
`"audio": "replace"` to use the new take's embedded audio or
`"audio": "mute"` to silence that picture placement when the edit would
affect audible embedded audio. To change both the take and its trim in
one patch, put `replace-source` before `trim` for that clip. OpenCut checks
the trim against the new take's source bounds.

The report lists old and new ranges, source availability, surrounding
material, transition windows and resulting duration. A valid apply writes a
new resolved TypeScript definition beside the original, so component and
asset paths stay editable. Parameterized input is saved at the resolved
parameter values used for the patch.

`insert-dialogue` adds timed video, separately recorded or cleaned audio,
and a caption in one ripple edit. It uses declared assets and track IDs,
mutes the picture's embedded audio, and moves clips and captions starting
at or after the insert. Place the insert at a cut or in a gap on both
destination tracks. A clip already playing through the insertion point
keeps its timing, and an overlap on the same track fails validation.
`sourceIn` defaults to zero and accepts a project frame number or rational
time. The caption defaults to the whole insert.
Optional caption `start` and `end` are relative frame offsets within it.
The dry run lists moved placements and reports nearby gaps and overlaps
in `insertChecks`.

```json
{
  "operations": [
    {
      "operation": "insert-dialogue",
      "id": "reaction-shot",
      "at": 600,
      "duration": 108,
      "picture": { "track": "picture", "asset": "camera", "sourceIn": 840 },
      "audio": {
        "id": "reaction-voice",
        "track": "dialogue",
        "asset": "cleaned-voice",
        "sourceIn": 72
      },
      "caption": {
        "id": "reaction-caption",
        "text": "Just a little",
        "end": 82
      }
    }
  ]
}
```

### Read the timing impact

Both commands above use the same planner. `affectedTracks` lists track IDs
and logical lanes (`caption`, `marker`). Each `affected` entry keeps the
original `before`, `after` and `movementFrames` and adds `changeType`
(`direct` or `propagated`), immediate `anchors`, and `causes` with zero-based
operation index, operation name, target ID and reason. A later direct edit
can have both ripple and edit causes. `duration.deltaFrames` describes the
whole timeline, not the sum of the movements.

Absolute placements still ripple by start time. Named fixed positions stay
put. Inserting at a cut adds the insert length to the relative clip link
across that cut; descendants resolve from the new boundary only once.
Author-clock links keep their clock; a displacement that cannot be expressed
in whole author frames is stored separately as `deliveryOffset`. Marker-relative
offsets are preserved, including locks inherited from fixed markers. A broken
dissolve retains its `before` range with `after: null`, `invalid: true` and both
participants in `anchors`. Trimming a duration-driven clip
recomputes its dependents even with `placement: "keep"`; `ripple` also
moves independent absolute placements. A trim cannot override two constrained
boundaries. Review `findings` for new gaps, new or enlarged overlaps, lost
clip tails (`truncation`) and `fixed-conflict` intervals. Translated gaps and
overlaps between the same neighbors are not new. The combined `audio` lane
can overlap intentionally, unlike two clips on the same track.

For example, inserting 30 frames before `scene` at frame 60 extends its
exclusive end from 120 to 150. With an outro fixed at 120 the report includes:

```json
{
  "kind": "fixed-conflict",
  "lane": "track:picture",
  "ids": ["outro", "scene"],
  "startFrame": 120,
  "endFrame": 150
}
```

Timing validation failures return `ok: false` with compiler issues, projected
ranges and a nonzero exit status. No output is published. Projected audio on
an invalid timeline uses existing audible placements and inserted dialogue,
not a rendered mix. Source, schema and layout validation still apply.

**Dialogue revision check (synthetic, 30/60 fps).** One `insert-dialogue`
operation added 90 author frames at delivery frame 60. Scene and caption
moved from `[60,120)` to `[240,300)`, the effect from `[118,128)` to
`[298,308)` and the outro from `[120,180)` to `[300,360)`. Manual downstream
timing edits: zero. Unintended shifts: zero; the playing music bed stayed at
`[0,150)`. This checks recompiled definitions, not playback or export.

**Verification handoff.** Task 7 can use `timingChange` on matched ranges
normalized to one delivery grid and `timelineFindings` from
`@opencut/core/video`. Combined lightweight verification belongs to task 7.
Real-media revision, comparison and final-export evidence remains outstanding
for scheduled CI.

## Review a short timeline clip

```sh
opencut preview clip revised.sequence.ts --from 560 --to 760 --size 960 --quick -o dialogue-preview.mp4
opencut preview clip revised.sequence.ts --from 560 --to 760 --size 960 --quality quality --picture-cache ./render-cache -o delivery-preview.mp4
```

Choose either `--quick` or `--picture-cache`. `--quick` composites at the
preview size and keeps the selected timeline, audio and captions. Fine
visual details can differ from delivery. `--picture-cache` composites at
the authored canvas size and scales after fetching or building the lossless
ranges that overlap the clip. To reuse an export's ranges, use its picture
cache and quality profile. The cached ranges must be at the authored canvas
size. `--from` and `--to` are project frames, with an exclusive end and a
30-second limit.

## Inspect one timeline frame

```sh
opencut timeline inspect edit.sequence.ts --timestamp 9.2 --metadata-only --json
opencut timeline inspect edit.sequence.ts --timestamp 9.2 --recipe-cache ./recipe-cache --json
```

Metadata-only inspection lists authored tracks, clip placements, intended
source times and crop. It skips media recipes, graphic compilation and cache
writes. The TypeScript definition still runs as trusted authoring code.
Use this mode on a read-only checkout. Resolved inspection requires a
writable project cache for locking, even when `--recipe-cache` points elsewhere.
Resolved inspection adds source paths, SHA-256 fingerprints, processed
stream information, recipe steps and the resolved view into source pixels.
For media clips, `source.sourceTime` is the time in the processed asset, and
`source.originalSourceTime` maps that position back through the recipe.
OpenCut reports mapped times to microsecond precision when a trim or
slow-motion recipe changes the source clock. The JSON marks unavailable evidence, including original/synthesized sample
provenance for a backend that provides no sample map.

## Check the installation

Run `opencut doctor --json --compact` from the environment that will run the
export. Each entry in `capabilities` gives a `status`, `reason`, and
`nextStep` (`null` if no action is needed). Status is `ready`, `unavailable`,
`unsupported`, or `unverified`. The summary covers encoding, native video
processing, dialogue tools, speech models and the graphics runtime.
Dialogue and speech workflows require FFmpeg and ffprobe in addition to
their local backends and models.

`opencut doctor` shows Bandit v2 checkpoint verification, ELUATE runtime
availability and overall dialogue separation readiness separately. Use
`capabilities.dialogueSeparation.status` in compact JSON for the same
readiness decision. Full JSON retains the model and backend details under
`ai.dialogue`. Its `ready` flag checks only the checkpoint and runtime.

Run `opencut models inspect --json` to diagnose a missing or incompatible
runtime or an unverified checkpoint. If the checkpoint is missing, use
`opencut models install bandit-v2` after approving the download. Neither
`doctor` nor `models inspect` installs tools or downloads models.

Run `opencut doctor --json` for full diagnostics and graphics schemas.
`media.ready` checks FFmpeg, ffprobe, the default H.264 and AAC encoders,
and the bundled Rust media engine. On macOS it also checks that the RSS
helper matches the installed version and can sample memory. The
`media.engine` field reports the executable version and protocol. If
`media.ready` is false, read `media.hint`. Reinstall OpenCut or rebuild a
source checkout if a bundled executable is missing or incompatible.

Check optional AI separately under `ai`. `opencut system inspect --json`
reports VideoToolbox configurations and model status for sample input sizes.
On macOS virtual machines it also checks whether native workers can process
sample frames through the guest driver. Run a short preview of the actual input
with the intended profile in the
same environment to confirm the processor can initialize.

## Live Preview

Live Preview is read-only. Watch the cut, select a clip and share **Copy context**
with your agent alongside the change you want. The agent edits the watched
`.sequence.ts` definition or uses [timeline patch](#patch-a-timeline) to prepare
a new definition. The viewer rebuilds when the watched source changes.

Run `opencut preview edit.sequence.ts --watch --ui` to open the local browser
player and timeline. Use `--no-open` to print the session URL without opening a
browser. Keep that URL private. Closing a tab leaves the session running.
Press Ctrl+C in the terminal to stop it.

The browser follows your system’s light or dark theme. The timeline shows
tracks in project order, including subtitles, transitions and markers.

Focus the timeline to use these shortcuts. When a slider or button has focus,
it handles its own keys.

| To                                      | Action                                                    |
| --------------------------------------- | --------------------------------------------------------- |
| Play or pause                           | **Space**                                                 |
| Mark the first and last frames to loop  | **I** and **O**                                           |
| Repeat the range or the entire cut      | Toggle **Loop** or press **L**                            |
| Clear both loop marks                   | **X** or click the range label                            |
| Jump to the first changed item          | **J**                                                     |
| Pin or clear a paused reference frame   | **P**                                                     |
| Toggle pinned and current frames        | **B** or click the pin label                              |
| Toggle playback statistics              | **D**                                                     |
| Seek                                    | Click the timeline or drag the orange handle on the ruler |
| Step one project frame                  | **Left** or **Right**                                     |
| Jump to the first or last frame         | **Home** or **End**                                       |
| Jump to the previous or next edit point | **Shift + Left** or **Shift + Right**                     |
| Select a clip with a stable ID          | Click the clip, even under the vertical playhead line     |
| Cycle through active items              | **Up** or **Down**                                        |
| Clear the selection                     | Click empty timeline space or press **Escape**            |

Pause and pin a frame before saving an edit. The pin keeps one image
in this tab until cleared or reloaded. Press **B** after the new revision
appears to compare it. Playback or seeking returns to the live picture.
**J** pauses at the earliest changed item in the displayed revision,
using the old position for a removal. Settings-only changes have no jump.
**D** shows the browser's displayed frame rate and dropped frames per
sample interval (about one second) for the current playback file.

To check a reaction, pause at its first frame, press **I**, step to the last
frame and press **O**. Press **L** to enable looping, then **Space** to play.
For example, F30–59 includes 30 project frames even at a lower preview rate.
An unset mark uses the corresponding end of the cut. Setting a mark past
the other clears the older mark. Turn Loop off to keep the marks for later.
Clearing them while Loop is on repeats the whole cut.

Marks stay in this tab across saves. Changing the project rate keeps the
full marked interval. For example, F0–29 at 30 fps becomes F0–59 at 60 fps.
When a boundary falls between frames, the start rounds down and the
exclusive end rounds up. A shorter cut limits the displayed range.
Extending the cut restores the original times unless you replaced or
cleared the marks. Reloading clears them. Browser seeking can introduce
a brief gap at the repeat point. Marks have no effect on exports.

The pointer changes from an open hand to a closed hand as you drag the
handle. Playback resumes from the paused audio time, even when several
project frames share one preview image.

Edit points include item edges, transition cuts, markers and project
endpoints. An item ends on its first excluded frame. The final jump stops
at the last playable frame.

Pause and choose **Copy context** to put a JSON review note on the clipboard.
It refers to the displayed generation and revision, even during a rebuild or
pending seek. It includes the zero-based frame, exact frame rate, marker IDs
at that frame and active timeline items across all tracks. Activity means
time overlap, including muted or covered items. It excludes labels, media
paths and session URLs. Review IDs before sharing. The preview prefixes
item IDs with `clip:`, `subtitle:` or `transition:`. A false `stable` or
`trackStable` flags a generated ID that can change after an edit.
The button requires browser clipboard permission and sends nothing to an agent.

Select a clip with a stable ID to keep it selected across compatible
rebuilds. Copy context and the viewer's `displayedFrame.selection` report
that ID, even if the playhead has moved away.

While dragging, **Scrubbing** marks a muted sample from a ready playback
file. That sample can be approximate, especially with an FPS cap. Without a
ready file, streaming mode requests individual [composited frames](RENDERING.md)
during the drag. Only one drag request runs at a time. Further moves update
the next target. Pause or release for an exact native preview. In review
mode, releasing the pointer seeks the prepared video. Step with the arrow
keys for exact project frames. Viewer evidence identifies the media used.

Video clips show frames sampled from their trimmed source range. Stills and
freeze frames show a single source image. On audio tracks, waveforms show
peaks from each clip's trimmed source before timeline gain, fades, and mixing.
Play the edit to check the mix. The browser retries temporary thumbnail and
waveform failures while their clips are visible. Missing sources stay blank
until the timeline changes.

### Reading timeline changes

The header shows the version on screen and the latest save in this session.
**Showing v1 · v2 ready** means the server has finished v2 while this tab
still displays v1. Wait for **Showing v2 · ready** before reviewing v2.
**Save queued** means the watcher has more work pending. **100% cached**
can appear while the complete file is still assembling.
Hover over the version to see section reuse and session media size when
section data is available. **Live** describes the connection only.

Saves preserve project time, playback intent, volume, zoom and scroll
position. Dashed green outlines show pending placements while the current
picture and timeline remain usable.

**EDITS QUEUED** counts timeline animations, including the one in progress.
The viewer plays edits in the order it receives them. A later save can
update the picture while earlier edits are still animating.
For example, you may see a clip arrive and then move to its corrected
position. Use **Copy context** to identify the revision and frame on screen.
For playback readiness, check [session status](#session-status).

Keep track and clip IDs stable across saves so the viewer can follow each
placement.

- **Add or remove.** Consecutive additions can fly in together and land in
  order. A removed clip collapses into sparks.
- **Split or join.** The flash marks the seam. OpenCut matches adjacent
  pieces that cover the same timeline and source ranges.
- **Move or trim.** Arrows show where a clip moves, including between
  tracks. A trim highlights the edge that changed. Ripple edits show the
  following clips and captions shifting in sequence.
- **Replace or slip.** A replacement changes the source. A slip shifts
  `sourceIn` and `sourceOut` equally while keeping the placement fixed.
  Both effects show source thumbnails when available.
- **Add a transition.** The transition grows from the cut or fade edge to
  its full range.

These effects appear in the viewer and in [walkthrough recordings](#record-a-live-preview-walkthrough).
They do not change the exported video. Enable reduced motion in your system
or browser to stop the animations and keep thumbnails and waveforms visible.

Preview errors expand at the player and a subsequent valid save retries
automatically.

The service watches the definition, local imports, declared media and fonts,
graphics dependencies, and the files passed to `--params` and `--mix-settings`.
Repeat `--watch-file <path>` for files read directly by authoring code, such as
JSON, subtitle fixtures, or text. These paths are relative to the definition
directory. The existing JSON argument paths remain relative to the terminal's
working directory.

### Playback quality and buffering

Both modes prepare the whole cut, even before a browser connects. Choose
when the viewer can start watching.

| Mode    | Command                                                  | When Play becomes available                                                            |
| ------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Default | `opencut preview edit.sequence.ts --watch --ui`          | After the opening section renders. Playback can pause if it catches up with rendering. |
| Review  | `opencut preview edit.sequence.ts --watch --ui --review` | After the complete video loads.                                                        |

When playback pauses to buffer, read the stage and zero-based frame in
the status bar. For example, `Buffering… preview request · frame 120 · 1532 ms`
means the player has spent about 1.5 seconds waiting for preview media
for frame 120. The timer restarts when the displayed stage or frame changes.

| Stage             | What the player is waiting for                                    | What to check                                                      |
| ----------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| `preview request` | The preview server to return media                                | Check the ruler for pending or rebuilding sections near the frame. |
| `browser loading` | The browser to load or seek within the returned media             | Check whether the same seek stalls after the whole cut is ready.   |
| `player waiting`  | The active video to resume playback after a browser waiting event | Note the frame and whether the pause repeats in `--review` mode.   |

The elapsed time covers that wait. It cannot identify a slow layer,
measure a single frame's render time or establish a decoder failure.

**Continuous preparation.** The default player prepares a short opening
and then sections ending at roughly five-second intervals, even when paused.
The ruler shows ready sections in green, rendering in blue, pending in gray,
changed sections awaiting rendering in orange, and failures in red.
The percentage measures prepared time. Play while sections are still arriving, or let OpenCut finish
and switch to a single verified video for continuous playback and looping.

When playback reaches a failed section, it pauses and opens **Preview error**.
The panel shows the requested time, frame, revision, active clips and error.
For a graphic that throws later in the section, use the graphic’s own clip ID
and timeline frame in the error. You can seek past the section, save a fix
or choose **Retry preview** to build a new revision.

OpenCut prioritizes the current position and upcoming playback, then
recently changed sections and gaps elsewhere. It periodically picks the
earliest gap so repeated seeks still leave time for background work.
Depending on available resources, it can prepare two sections at once.
A save cancels obsolete work in both workers and preserves completed
sections whose inputs still match.

On save, OpenCut compares resolved layers, transitions, graphics, media and
mix settings for each section. Split independently editable React scenes
into separate clips and modules. Changes inside a shared bundle can affect
every use of it. Timed edits invalidate whole intersecting sections. Routed
audio, mastering and audio-reactive graphics can require broader updates.
Compatible sections reuse encoded picture packets when the sound changes.
For ordinary mixes of at least ten seconds, OpenCut can prepare one
sample-aligned audio track in session storage (up to 128 MiB) and read each
section at its original offset. A music-only edit can reuse the previous
full video and replace the audio in one pass. OpenCut aligns section cuts
to the playback frame grid when possible. An incompatible frame rate,
a short final section or missing pictures can require a fresh full render.
If that happens, a seek to an uncached frame can interrupt the full render.
When the sections are compatible, OpenCut lets the short join finish.

**Review mode.** The player shows **Ready for review** when it has loaded
the prepared video. Reloading the page reuses the file. Stopping the
server clears the temporary review file.

After a save, you can keep watching the previous cut while OpenCut prepares
the update. When the new video is ready, playback switches at the current
audio time. A save that leaves the revision unchanged can reuse the same
file. For an exact project frame, use the arrow keys.

Review keeps private picture sections in the running session. On an
eligible save, a caption change rebuilds the roughly five-second sections
it intersects. Replacing an embedded font also invalidates sections where
the rendered glyphs or layout change. The encoder uses the whole cut's
playback clock, including when the last frame falls between capped ticks.
Unchanged audio can be copied from the preceding review. A mix change
can reuse the complete picture unless an audio-reactive layer changes.

The first load has extra work to prepare reusable sections. Short cuts
with fewer than two sections, cuts over 150 section spans, missing section
media or an unsuccessful join can require a full pass. A tab never plays
a private section. Wait for the header to show the new save. Review
sections stay out of the persistent playback cache.

**Preview settings.** `--size` sets the longest side in pixels (64–1920, default 640).
`--fps` caps playback at 30 fps by default. Choose a rate from 1 to 120 as an
integer or a fraction such as `30000/1001`. Use `--fps project` to play at the
authored rate. These flags set the launch defaults. For
a 16:9 edit, this gives you up to 1920×1080 at 30 fps.

```sh
opencut preview edit.sequence.ts --watch --ui --size 1920 --fps 30
```

To switch while reviewing, create `preview.json` with
`{"size":1920,"fps":30}` and launch the session with

```sh
opencut preview edit.sequence.ts --watch --ui --preview-settings preview.json
```

For a timing check, change the file to `{"size":960,"fps":"project"}`.
The server watches this file alongside the edit. All tabs follow the new
preview revision. Omitted settings use the launch defaults. Use a JSON
object of at most 4096 bytes with just these two optional fields.

The frame-rate cap applies to short playback windows and the complete
preview. OpenCut can use a slightly lower rate to fit whole frames into the
edit's timing. A window shorter than one frame at the selected rate still
shows a single picture. Frame stepping uses the project frame rate, and
exports use their own render settings. `--quality`, recipe processing
options, and audio mix options also apply to Live Preview.

For layered footage or animated graphics, try `--size 540 --fps 15` to
reduce playback work without changing export settings. To check timing at
a cut, pause and step through the project frames. See [how Live Preview
reuses frames and workers](RENDERING.md#live-preview-workers).

### Preview cache storage

**Cache limits.** The default playback cache holds up to 768 MiB and 192
media entries per server session. Set `OPENCUT_LIVE_CACHE_BYTES` before
launch to change the session byte budget. Active readers and browser leases
protect their files. OpenCut also protects the sections used to assemble
the full video until the join finishes. It can then evict those sections
to make space for the finished video, starting with the least recently
used files. Restarting the server clears session storage. During a review
update the outgoing video has a separate temporary allowance, up to
1.5 GiB combined. Each video must still fit within 768 MiB. OpenCut frees
the extra space when readers release the old video. Source snapshots have
their own limit.
New recipe output written to scratch has a separate per-revision limit.
Verified recipe cache hits are counted separately.

**Across restarts.** Default streaming mode also stores rendered audio and
video sections in `live-v1/` under the recipe cache, normally `.opencut/cache/live-v1`. These files can contain private media. OpenCut checks identity and checksum before copying each section. It skips sections over 32 MiB and stops admitting new sections at 512 MiB by default. Set `OPENCUT_LIVE_DISK_BYTES` to adjust that limit or zero to disable persistent reads and writes. The project cache policy controls age-based cleanup.

For a session that keeps playback sections only until the server stops,
launch with the disk cache disabled.

```sh
OPENCUT_LIVE_DISK_BYTES=0 opencut preview edit.sequence.ts --watch --ui
```

If older files are still in use, close unused tabs. OpenCut retries when
space becomes available. If a single video exceeds 768 MiB, restart with
a smaller `--size` or lower `--fps`. Streaming mode can still play short
sections. Review mode requires the complete file.

### Session status

To monitor preparation while editing, start a session without opening a tab.

```sh
opencut preview edit.sequence.ts --watch --ui --no-open --json
```

The startup record contains a private player `url` and a `statusUrl`.
You can also append `status` to the player URL, keeping its trailing slash.
In a second terminal, replace the placeholder with the printed `statusUrl`.

```sh
curl --fail --silent --show-error '<statusUrl>'
```

Read these fields together when checking readiness.

| Field           | Meaning                                                                                                                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review`        | True when the session was launched with `--review`.                                                                                                                          |
| `reviewReuse`   | On a ready review file, `assembly` describes how it was built (`full`, `previous`, `sections` or `fallback`). `audioReused` indicates a packet copy from a prior review.     |
| `buildStatus`   | `succeeded` means the definition built successfully. Video rendering may still be underway.                                                                                  |
| `playbackReady` | The latest revision has a complete playback file and no newer save is queued. Streaming can play short sections while this is false. An empty timeline has no playback file. |
| `previewError`  | A preview failure, including render or storage errors. Check its generation and message.                                                                                     |

For example, `assembly: "sections"` with `audioReused: true` means OpenCut
joined picture sections and copied the previous audio. Sections can be
freshly rendered or reused. `previous` reuses a whole picture, `full`
renders it in one pass, and `fallback` retries without picture or audio
reuse after an assembly error.

For a nonempty cut, wait for `playbackReady` before reporting the full
video ready. The server can reach this state before anyone opens the player.
In default mode, if a playback section fails, `previewError` reports its starting frame and
diagnostic even with no viewer connected. Stop waiting for that generation
and investigate the error. A successful build can still fail during playback.
To check a particular save, first confirm that the watcher has seen it,
`buildStatus` is `succeeded` and `latestBuildSourceRevision` equals
`sourceRevision`. Check `buildError` if the definition fails to build.

#### Reading the timeline cache

Match `cache.generation` to `latestSuccessfulBuildGeneration`.
The `cache` object can be null during a rebuild, on an empty timeline, in
recording sessions or when review uses a single full pass. In review,
100% means all pictures are available for assembly. Check `playbackReady`
for the complete video and `viewers` for what each tab is actually showing.

| Field under `cache`                           | Meaning                                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `cachedSeconds`, `durationSeconds`, `percent` | Prepared duration, total duration and whole percentage of the timeline ready to play.                                                      |
| `ranges`                                      | Project-frame intervals with inclusive `start`, exclusive `end`, `state` and `reason`.                                                     |
| `hits`, `misses`                              | Sections found or missing in session storage when this generation was planned. A miss can still reuse the picture when only sound changed. |
| `diskHits`                                    | Sections subsequently restored from disk. These can also count as initial misses.                                                          |
| `activeWorkers`, `bytes`                      | Active render jobs for this generation and bytes held in session media storage.                                                            |
| `fullyCached`                                 | All sections are playable. The complete playback file may still be assembling.                                                             |

For a 30 fps project, this range covers 01:30 up to 01:35 even if the
preview plays at 15 fps.

```json
{ "start": 2700, "end": 2850, "state": "invalidated", "reason": "picture" }
```

The states match the timeline colors. `pending` is gray, `invalidated` is
orange, `rendering` is blue, `ready` is green and `failed` is red.
The `reason` field describes what changed (`picture`, `audio` or null).
It can remain after rendering. For a failed range, read the diagnostic
in [`previewError`](REVIEW.md#diagnose-a-failed-preview).

#### Confirming what a viewer sees

The status endpoint uses `statusVersion: 1`. It reports the latest seen
`sourceRevision`, the most recent build attempt with its source revision,
the latest successful build generation, and any build error. A successful
build can be ready while a tab is still displaying an earlier generation.
`viewerConnected` and `viewers` report browser acknowledgments. Each tab
reports its displayed generation and frame, or null while awaiting its
first picture. A displayed empty timeline has a generation and a null
`displayedFrame`. A closed tab reports its departure. Missing heartbeats
expire after 15 seconds.

If a tab returns to a running session after its displayed preview file has
expired, it requests fresh media at the current position. The session reports
the replacement in `displayedFrame` after the browser displays it.

To confirm that a specific tab has caught up, wait for `buildStatus` to be
`succeeded`, `latestBuildSourceRevision` to match `sourceRevision`, and that
tab's `displayedGeneration` to match `latestSuccessfulBuildGeneration`. A
save that leaves the picture unchanged can advance the displayed generation
while reusing the same `displayedFrame.evidence.mediaUrl`.

`adapterStatus` reports `ready`, `recovering`, or `failed`. If a worker
disconnects or ignores cancellation, the session keeps its last displayed
picture and tries a fresh worker using the latest saved files. During
recovery, the previous successful build and viewer acknowledgments remain
available. If recovery fails, `adapterError` gives the reason and
`buildStatus` reports `failed`. A save during recovery is picked up by the
watcher and can still be captured by the same session.

After a tab commits a picture, its `displayedFrame.evidence.mediaUrl` points
to the exact PNG or playback MP4 served to that tab. Resolve it relative
to `url`. For a playback MP4, `frameOffset` measures the distance from the
start of the MP4 in project frames. Divide it by the project frame rate to
get the time in the MP4. With a playback cap, that offset can differ from
the encoded frame index. Playback frame reports are sampled, so use a
paused frame when checking a specific change. Keep the session URL private
and retrieve the evidence while the tab is displaying it.

Use `preview --watch --json` for machine-readable watch events without the
browser UI.

### Record a Live Preview walkthrough

```sh
opencut preview record edit.sequence.ts --output walkthrough.mp4 --json
```

This command opens the actual Live Preview in headless Chromium and records
its paused viewer and timeline in a silent 1280×720, 30 fps MP4. It uses
FFmpeg and an existing Chromium installation. Set `--browser-path` or
`OPENCUT_LIVE_BROWSER_PATH` to point to a Chromium or Chrome executable.
With neither set, the command uses the browser in Playwright's local cache.
Use `--watch-file` to include extra saved inputs. Paths are relative to the
definition.

After `preview-recording-started`, send a JSON line such as
`{"holdSeconds":1.5}` on stdin. Add an optional zero-based `frame` to
point the viewer at a specific part of that revision. The first mark captures
the current saved definition. For each later mark, save the next revision
and send the mark. Wait for `preview-revision-recorded` before saving again.
The event includes `sourceRevision`, the `generation` acknowledged by the
recording tab, and the number of `frames` captured.

Each hold lasts 0.1–30 seconds and includes [timeline animations](#reading-timeline-changes).
The recorder excludes time spent waiting for a build or for the viewer to
display the revision. A short hold can end while edits are still animating.
Give a large batch a longer hold, or split it across saves if you want each
change to finish before the next picture appears. Allow time for the last
effect to settle before closing stdin. The `preview-recording-completed`
event reports `output`, `marks`, `frames` and `fps`.

This script records an empty timeline, a one-minute cut with an end card,
and a 30-second cut. It creates a temporary project with synthetic title
cards and prints the finished MP4 path.

```js
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const project = await mkdtemp(join(tmpdir(), 'opencut-walkthrough-'));
const definition = join(project, 'edit.sequence.ts');
const output = join(project, 'walkthrough.mp4');
const opening = {
  id: 'opening',
  at: 0,
  duration: 900,
  text: { content: 'Studio demo' },
};
const endCard = {
  id: 'end',
  at: 1650,
  duration: 150,
  text: { content: 'End card' },
};
const clipsByStep = [[], [{ ...opening, duration: 1650 }, endCard], [opening]];

async function save(index) {
  const clips = clipsByStep[index];
  const edit = {
    canvas: { width: 640, height: 360, frameRate: 30 },
    tracks: clips.length ? [{ id: 'titles', type: 'text', clips }] : [],
  };
  await writeFile(definition, `export default ${JSON.stringify(edit)}\n`);
}

await save(0);
const recorder = spawn(
  'opencut',
  ['preview', 'record', definition, '--output', output, '--json'],
  {
    stdio: ['pipe', 'pipe', 'inherit'],
  },
);
const closed = once(recorder, 'close');
const events = createInterface({ input: recorder.stdout });
let next = 0;
for await (const line of events) {
  const { event } = JSON.parse(line);
  if (
    event !== 'preview-recording-started' &&
    event !== 'preview-revision-recorded'
  )
    continue;
  if (next === clipsByStep.length) {
    recorder.stdin.end();
    continue;
  }
  if (next > 0) await save(next);
  recorder.stdin.write(
    JSON.stringify({ holdSeconds: next === 0 ? 1 : 1.5 }) + '\n',
  );
  next++;
}
const [code] = await closed;
if (code !== 0) throw new Error(`Recording exited with status ${code}.`);
console.log(output);
```

Save the script as `record-walkthrough.mjs` and run
`node record-walkthrough.mjs` with `opencut` on `PATH`.

## Render quality profiles

`render` and `batch` default to `quality`. All `preview` commands, including
`preview --watch`, default to `fast`. Set `--quality fast|quality|maximum`
to select a profile. It controls encoding and any interpolation or
super-resolution step that has no authored quality override.
`timeline inspect` defaults to `quality` and accepts the same flag to inspect
another recipe profile.

The table assumes automatic processor selection. An explicit
`superResolution.backend` in the recipe takes precedence.

| Profile   | AI interpolation                                                        | AI super-resolution                                        | MP4 encoder preset and CRF |
| --------- | ----------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------- |
| `fast`    | VideoToolbox low-latency midpoint                                       | VideoToolbox low-latency 1.5× or 2×                        | ultrafast, 28              |
| `quality` | VideoToolbox offline frame-rate conversion revision 1, quality priority | SwiftVR when available, otherwise VideoToolbox temporal 4× | veryfast, 17               |
| `maximum` | Same as `quality`                                                       | Same as `quality`                                          | medium, 16                 |

CRF applies when the video bitrate is unspecified. H.264 and HEVC use
libx264 and libx265 respectively. PNG previews use lossless encoding.
An unsupported AI step reports how to check its requirements. Select a
different profile or adjust the recipe explicitly. `system inspect --json`
lists the profile defaults, model configuration probes, host worker cap and
memory pressure. Run the actual render to verify support for a particular
source. The [benchmark instructions](#performance-benchmarks) use generated
motion, audio and subtitle fixtures.

## Media tools

`probe`, `extract-frame`, and `separate-dialogue` accept local source paths.
Choose a destination that supports hard links for `extract-frame` so it can
publish the completed PNG atomically.

### Inspect a short source or export window

```sh
opencut media window take.mov --start 3.2 --end 5 --output edge.png --compact
opencut media window final.mp4 --start 4 --end 5 --min-rms-dbfs=-40 --json
```

Choose a duration from 0.1 through 30 seconds, inclusive. Measure both
endpoints from the first picture frame or, for audio alone, the first sample.
For example, `--start 2.02 --end 32.02` selects exactly 30 seconds. The
source must cover the entire interval.
`--count` selects 1–12 equal bins, default 8. The optional new PNG shows
one thumbnail per bin and a peak envelope below when sound exists. Samples
are approximate. Use contact sheets for exact frame boundaries. The command
writes no files without `--output`. Local FFmpeg and ffprobe are required.

Each bin reports its start, average RGB component (0–255 including black
padding) for a sampled thumbnail, and sample count, peak and RMS in dBFS for
available sound. Audio uses 16 kHz mono or stereo, with multichannel downmix.
Null levels indicate digital silence or no samples. These are screening
measurements, unsuitable for mastering. `--compact` omits ordinary bins.
With `--min-mean-rgb` or `--min-rms-dbfs` every bin must meet the floor.
A missing requested stream or low bin gives exit 1 and `review-required`
with timecoded issues. Otherwise expect `passed` with thresholds or `sampled`
without them. Use the equals sign for negative values.

### Compare takes

```sh
opencut transcript digest a.json --candidate b.json --candidate c.json
opencut transcript digest a.json --start 5 --end 8 --words --json
```

Each text row carries the segment ID, inclusive
zero-based word range, source seconds and quote. The JSON form returns
an array of paths with rows. Segment changes and gaps of at least `--gap`
seconds (default 0.5) start new rows. The command accepts [local transcripts](#local-transcription-and-corrected-timing)
and [external word timings](SDK.md#selected-speech). It reads the JSON
files without opening the media or running a speech model.

Time ranges include the start and exclude the end. OpenCut compares
boundaries at microsecond precision. For `--start 5 --end 8`, a word
ending at 5 or starting at 8 is excluded. A word spanning 5 is included
in full. Word indices stay relative to the original segment, even with
`--words`. A word spanning two adjacent windows can appear in both.
Match by file, segment and word index before combining selections.

A row marked `!` (the JSON `review` field) shows the whole uncertain
segment, even with `--words`. A nonempty sidecar `review` array flags the
segment even if its only entry is blank. In that case the digest displays
`Alignment needs review`. Check the recording, correct the alignment and
run the digest again before making a word or phrase cut.

See the [first-cut example](EDITING.md#assemble-selected-speech-when-applicable)
and [how to keep a cutaway in sync after a retake](SDK.md#semantic-timing).

### Dialogue separation

```sh
opencut separate-dialogue recording.wav --output stems --json
```

The command writes `dialogue.wav` and `background.wav` to a new directory.
On success, `--json` retains the `dialogue` and `background` paths and adds
`diagnostics` with `sourceMeanVolumeDb`, `dialogueMeanVolumeDb` and
`levelDifferenceDb` (dialogue minus source). Levels are whole-file RMS in dBFS
for the normalized model input and the final dialogue WAV. Digital silence,
unavailable measurements and undefined differences appear as `null`.
Measured dialogue silence can still trigger a warning. Missing analysis alone
cannot trigger one.

Check `warnings` for `DIALOGUE_NEAR_SILENT` when an active source yields
nearly silent dialogue. The warning requires a source mean of at least -40 dB and a dialogue mean of -70 dB or lower. A large drop alone does not trigger it. Review the stem before using it on the timeline.
Music or environmental sound with little speech can produce this result.
The warning leaves both files and the successful exit status intact. OpenCut
never substitutes the original mix for the dialogue stem.

If the ELUATE runtime or multilingual Bandit v2 checkpoint is unavailable,
the JSON diagnostic on stderr has `error.code` set to `MISSING_DEPENDENCY`.
Run `opencut models inspect --json` to see which prerequisite needs attention.
Use `opencut models install bandit-v2` or `opencut models remove bandit-v2` to
manage the checkpoint. See [optional AI setup](INSTALL.md#optional-ai).

SIGINT (Ctrl-C) and SIGTERM also cancel the prerequisite checks, including the
Python probes and checkpoint verification. The command exits with status 130
for SIGINT and 143 for SIGTERM.

### Local transcription and corrected timing

OpenCut uses Qwen3-ASR and its optional ForcedAligner locally. Set up a
Python environment with the `qwen-asr` package and download the desired
model directories using Qwen's published setup instructions. Point
`OPENCUT_SPEECH_PYTHON` at that Python executable,
`OPENCUT_QWEN_ASR_MODEL` at the recognizer weights, and
`OPENCUT_QWEN_ALIGNER_MODEL` at the aligner weights.
`opencut doctor --json` reports the runtime, weights and alignment
languages. OpenCut runs the worker offline. [Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR)

```sh
opencut transcribe take.mp4 --start 9.2 --end 15 --language Chinese --output draft.json
opencut transcript align take.mp4 --transcript corrected.json --output aligned.json
opencut transcript export aligned.json --output aligned.srt
```

Use a whole media file, a selected source interval, or dialogue-separated
audio. Video timestamps are relative to the first picture frame. Audio-only
timestamps are relative to the first audio sample. Start and end times
use that source clock, including when audio leads the picture in the file.
Save a copy of the UTF-8 sidecar and edit each segment's `text`. Alignment keeps the segment IDs and the exact edited text, including mixed
language and punctuation. It reports unmapped or invalid timings in
`review`. Source-relative word or character times are available when
ForcedAligner supports the selected language. Export reads the aligned
sidecar and writes SRT or VTT on the source clock. For narration or
captions on another timeline, see [the SDK examples](SDK.md#build-narration-and-captions-together).

## Online media

`online search` reads a JSON request. `online download` returns the downloaded
file's path and provenance for use in a definition. Cancelling an in-flight
frame extraction or download discards partial output.

See the [definition reference and examples](VIDEO_DEFINITIONS.md).

## Media recipes

```sh
opencut recipes inspect edit.sequence.ts --json
opencut recipes validate edit.sequence.ts
opencut render edit.sequence.ts --recipe-cache ./recipe-cache --recipe-workers 2 --output final.mp4
```

`recipes inspect` and `recipes validate` check source streams and ordered
steps without transcoding. For picture-clock trims on original inputs, they
also check the decoded frame window. For later steps, use `render plan` with
the cache for the upstream recipe artifacts.
The normal `validate`, `inspect`, and `render`
commands and all preview modes accept these processing options when compiling referenced
recipes.

| Option                     | Default and scope                                                                                                                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--recipe-cache`           | Project targets default to `.opencut/cache` under the project root. A custom directory must support file locks and atomic rename. Keep it private. Project cleanup excludes external caches.                                                                      |
| `--recipe-workers`         | Defaults to 1. Accepts up to 16 as a ceiling, with a host cap based on CPUs and memory (at most 4). macOS memory-pressure warnings limit new work to one active stage.                                                                                            |
| `--recipe-temp-bytes`      | 4 GiB for staged media per invocation, split evenly among workers. The OS file limit rounds down and can be stricter on Linux depending on the shell.                                                                                                             |
| `--recipe-memory-bytes`    | Total native budget, capped at a quarter of installed memory (up to 8 GiB on Apple Silicon). Stages reserve up to 1 GiB normally, 2 GiB for offline interpolation, and 4 GiB for offline super-resolution.                                                        |
| `--recipe-buffered-frames` | 32 frames per FFmpeg filter graph. VideoToolbox interpolation needs 3 surfaces, fast super-resolution 2 and offline VideoToolbox super-resolution 4. SwiftVR needs 32 frames. Denoise needs the current and output surfaces plus the configured reference window. |
| `--recipe-max-pixels`      | 8,847,360 pixels per input or output frame.                                                                                                                                                                                                                       |
| `--recipe-timeout-ms`      | 1,800,000 milliseconds per step.                                                                                                                                                                                                                                  |

Processing limits apply to fresh recipe work. Matching inputs, effective AI
profiles, algorithm settings, and backend fingerprints reuse completed entries.
A change to the worker, encoder settings or system version can rebuild affected
steps and their dependents on the next run.

The CLI keeps cache entries in `.opencut/cache` inside the project. Use [project housekeeping](PROJECTS.md) to review and authorize cleanup.

Export scratch defaults to the system temporary directory. Set
`OPENCUT_SCRATCH_DIR` to an existing directory outside the project and output
folders if you need a different location. Scratch and output must be on the
same filesystem for atomic publication.

Foreground rendering reports step starts, media time, completions, and cache
hits on stderr. A successful `render --json` includes `recipeProcessing` when
recipes were used. Each entry has `assetId`, a zero-based `step`, a cache
`key`, and a `status` of `completed` or `cache-hit`.

SIGINT and SIGTERM cancel active steps. See [build recovery](#build-recovery)
for abrupt exits and retries.

Fresh recipe execution requires macOS or Linux and FFmpeg with
`-filter_buffered_frames` and FFV1 encoding in MOV. Verified on macOS with
FFmpeg and ffprobe 9.0.2. Node versions that mark the built-in SQLite module
experimental may print a warning on stderr when opening the build cache.

`interpolateFrames` and `smoothSlowMotion` add local VideoToolbox inference to
referenced video recipes. Source identity, prior steps such as `trim`, target
rate, quality, scene settings, and the backend build and OS identify the
cached result. The memory budget samples the combined RSS of the decoder,
model worker, and encoder every 50 ms. macOS pressure is sampled separately
to account for allocations outside that tree. New stages fail when pressure
is critical. Native inference checks happen on a fresh execution of
`validate`, `inspect`, `preview`, or `render`. See the
[AI recipe settings and supported inputs](VIDEO_DEFINITIONS.md#ai-interpolation).

`superResolution` and `denoise` use the same cache, progress, and cancellation
controls. Put `trim` first to limit inference to a source range. For UHD,
start with one recipe worker. After [setting up SwiftVR](INSTALL.md#swiftvr),
check the host defaults and the plan for the specific clip.

```sh
opencut system inspect --json
opencut recipes inspect edit.sequence.ts --quality quality --json
```

Check `parameters.backend` and `inferenceSize` on the upscaling step before
running `validate`, which can process the clip. See
[enhancement presets and limits](VIDEO_DEFINITIONS.md#ai-enhancement).

### Verify interpolation and upscale

For a comparison, make two definitions with the same clip trim, timeline
placement, canvas and frame rate. Use the original asset in the comparison
without interpolation. For upscale, use a `resize` recipe with `lanczos`
at the same target dimensions as `superResolution`. Final renders sample
local texture per shot. When a shot loses texture, VideoToolbox falls back
to Lanczos for that shot. SwiftVR keeps its result and reports a warning.

Keep the timeline at
60 fps for a 30-to-60 fps interpolation comparison. A 30 fps timeline
samples the composition on a 30 fps grid even if the export is set to 60.

```sh
opencut probe source.mp4 --json > source.probe.json
opencut inspect processed.sequence.ts --json > processed.inspect.json
opencut timeline inspect processed.sequence.ts --frame 60 --json > sample.json
opencut render baseline.sequence.ts -o baseline.mp4 --fps 60
opencut render processed.sequence.ts -o processed.mp4 --fps 60
opencut probe processed.mp4 --expect-fps 60 --json > delivery.probe.json
opencut preview contact-sheet baseline.mp4 --frames 59,60,61 --output baseline.png
opencut preview contact-sheet processed.mp4 --frames 59,60,61 --output processed.png
```

Read the input rate from `video.frameRateRatio` in the source probe, the
actually processed rate from the relevant asset's `metadata.frameRateRatio`
in the definition inspection, the timeline rate and source sample from
`frameRate` and `visualClips[].sourceTime` in the timeline inspection,
and the delivered rate from the output probe. `inspect` materializes
referenced recipes with the default `quality` profile. Set a recipe's
`quality` for a comparison that uses another AI profile. Both contact-sheet
manifests identify each sampled frame and its presentation timestamp.
Choose a few consecutive frames at a turn, occlusion, moving light, or cut
to check for ghosting. Compare faces, fabric and small lettering at matched
sizes, looking for oversharpening and changes across successive frames.

`probe --expect-fps` checks the reported average video stream rate as an
exact fraction. The JSON result includes `frameRateCheck.expected` as a
numerator and denominator, `actual` as a fraction string or `null`, and
`passed` as a boolean. A mismatch still returns the result on stdout and
exits with status 1. Use the intended delivery rate, including 30 fps for a
30 fps delivery from 60 fps footage. To check every decoded presentation
timestamp against an approved export, use [`verify export`](#post-export-verification).

## Build recovery

```sh
opencut build inspect edit.sequence.ts --recipe-cache ./cache --json
opencut render edit.sequence.ts --recipe-cache ./cache --output final.mp4
```

Foreground compilation and rendering write local receipts in the recipe
cache. `build inspect` resolves the current definition and inputs and reports
their build ID, last compilation state, recorded recipe stages, and render
states. Use the same cache, parameters, `--quality` and `--no-subtitles` selection as
the original build. Inspection evaluates trusted TypeScript and hashes
inputs. If the definition or inputs changed, inspection addresses the new
build.

- `steps[].reusable` means the recorded SHA-256 receipt matches a published
  or staged recipe result. Inspection leaves verified staging in place for
  the next retry, which checks the current recipe inputs and backend.
- `renders[].state` describes the output. A `rendered` entry includes its
  verified checksum. The optional `renders[].lastAttempt` describes a newer
  attempt separately, so a failed overwrite can coexist with a valid MP4.
  `missing-or-corrupt` means the published file is missing or its bytes no
  longer match the receipt.

After a crash, rerun the command with the same cache. Completed processing
is checked against its SHA-256 receipt before reuse. The key includes the
source bytes, relevant probed inputs and step settings, upstream output,
and the backend fingerprint. A layout-only edit can reuse the same media
stages. An interrupted encoder starts over in new scratch space. A retry
with the same scratch location removes the old scratch for that build and output. A verified MP4 is
published atomically; a failed or interrupted overwrite leaves any previous
output intact until a replacement is verified. If inspection finds the MP4
was already published, use it, or choose a new output explicitly.

### Source changes during a command

In JSON mode, a detected source change reports `error.code: "SOURCE_CHANGED"`
on stderr. Read `error.sourceChange` for the `path`, `stage` and observed
identities in `before` and `after`. An identity includes device, inode, size,
modification time and change time. An unavailable identity is `null`,
including when an input disappears. `beforeSha256` and `afterSha256` are
optional. When OpenCut verifies both sets of bytes, it reports `content`
as `"unchanged"` or `"changed"`. If either hash is unavailable, it reports
`"unknown"`.

Pass `--retry-source-change` to `validate`, `render` or
`preview contact-sheet` to make at most one fresh attempt after a detected
change with verified identical content and a still-matching file identity.
A JSON retry writes a `source-change-retry` event to stderr before the next
attempt. For a definition contact sheet, the retry recompiles the definition
before sampling. For an MP4 contact sheet, it rebuilds the decoded frame
index. For changed or unknown content, let any writes finish and restore
any missing input before rerunning on the intended revision. Each attempt
rechecks its inputs. A failed attempt leaves existing deliveries available.

When a source changes after picture ranges have been cached, look for
`error.sourceChange.completedPictureRanges`. For example, a dialogue
recording can disappear during audio preparation after picture composition.
Use `render plan` with the same cache and settings to see which ranges still
match the current inputs. `build inspect` checks recorded recipe stages for
the current build.

## Portable projects

`package` and `package verify` reject `renderer: 'external'`. To move an
editable project with these assets, copy the definition, scripts and all
declared inputs together. Recreate the interpreter environment on the
destination and check a preview frame there.

```sh
opencut package src/edit.sequence.ts --root . --resource src/captions.txt --output ./bundle
opencut package verify ./bundle --json
opencut render ./bundle/opencut.bundle.sequence.ts --output ./final.mp4
```

Move the entire bundle. The generated TypeScript entry rebuilds the selected
composition using the bundled inputs, even without the original TypeScript
packages installed. Use `--params` at packaging time to choose a variant.
Keep the generated entry named `opencut.bundle.sequence.ts` at the bundle root.
When rendering that entry, OpenCut verifies the package inventory and hashes,
then reads the generated default export as data. Verification rejects symlinks
at the manifest or entry and anywhere along a listed dependency path.
Copy the editable sources from `project/` to make changes, then package them
again.

Choose a new output directory under an existing parent. The default root is
the directory containing `opencut.json`. Use `--root` to narrow the packaging boundary. The package collects declared media and fonts, static
relative imports (including type imports), and computed imports run for
the selected composition. Supply `--resource` once per additional local
authoring file, such as a subtitle file read directly with Node. Resource
paths are relative to the project root. Use relative imports for project
modules in a bundle, including modules normally loaded through Node `#`
aliases. Files required only by other parameter selections or arbitrary
filesystem reads are not inferred. Unresolved relative imports, escaping
paths, symlinks, and destination collisions fail.

The `opencut-package.json` manifest records input hashes, payload bytes,
recipes, toolchain and native backend requirements. `package verify` checks
the inventory and hashes. Rendering checks the backend requirements on the
receiving machine. Package only assets and fonts you can redistribute.
Caches, native models, system frameworks and third-party Node packages
are not copied. Choose a compatible OpenCut build and FFmpeg
installation.

Packaging pins the selected super-resolution backend. If the recipe omits
`quality`, packaging selects the backend using the quality profile.
For SwiftVR packages, [install MLX-Gen and the weights](INSTALL.md#swiftvr)
on the receiving Mac and run `system inspect --json` there.
VideoToolbox recipes still require supported Apple Silicon
hardware and macOS; Apple does not expose a separate model version, so
results can vary with the OS. The recorded backend version identifies the
required processing behavior. A compatible worker or encoder update can
invalidate cached media while preserving compatibility with existing packages.

Packaging needs space for the listed payload once, plus small manifest
and filesystem overhead. Sources shared by clips are copied once per path;
the filesystem can use copy-on-write clones. Recipe cache and render
scratch usage are separate. Verification checks integrity, not authorship;
only run the archived TypeScript if you trust it.

## Batch rendering

```sh
opencut render examples/video/short-batch.sequence.ts --params examples/video/short-batch.params.json -o final.mp4
opencut batch examples/video/short-batch.sequence.ts --variants examples/video/short-batch.variants.json --output-dir ./outputs --concurrency 2 --json
# After correcting a failed tall variant in the manifest
opencut batch examples/video/short-batch.sequence.ts --variants examples/video/short-batch.variants.json --output-dir ./outputs --only tall
```

For multiple deliveries of one cut, put the output settings in a reusable
variants file. This example assumes a landscape 16:9 edit.

```json
[
  {
    "id": "master",
    "delivery": {
      "outputSize": { "width": 2560, "height": 1440 },
      "fps": 60,
      "codec": "hevc"
    }
  },
  {
    "id": "social",
    "delivery": { "resolution": "1080p", "fps": 30, "codec": "h264" }
  }
]
```

```sh
opencut batch edit.sequence.ts --variants deliveries.json --output-dir outputs --picture-cache .opencut/cache --json
```

MP4 delivery already uses fast start. The shared picture cache reuses
compatible lossless ranges. Different output sizes may require separate
compositions. No variant depends on decoding a previous MP4.

The variant file is a JSON array of entries with `id` and optional `params`,
`delivery` and `output`. Delivery fields override batch defaults. Choose a
project `profile`, an `encoder`, `codec`, `videoBitrateKbps`, `audioBitrateKbps`,
`fps` (integer or numerator/denominator object), and either `resolution`
or an even `outputSize`. Each output is a flat MP4 basename in the output
directory and defaults to `<id>.mp4`. Use letters, digits, hyphens, and
underscores for IDs and basenames, starting with a letter or digit. The
batch creates its output directory, rejects duplicate names
case-insensitively before compiling, and publishes each verified file
atomically to a new path. Use `--only id,id` to retry selected IDs after
fixing the manifest. Use a fresh directory to rebuild successful IDs.

Each variant validates its own parameters. The default is to continue when a
variant fails. `--fail-fast` cancels outstanding work after the first
failure. SIGINT or SIGTERM stops active and queued jobs. Completed files
remain available. With `--json`, stdout contains `{ ok, variants }` in
manifest order. Each variant result has `id`, `output`, `elapsedSeconds`, and
`status`. A `completed` result contains `render`. A `failed` result contains
`phase` and `error` with a code and message. A `cancelled` result contains
`reason`. A batch with failed or cancelled variants exits nonzero.

Stderr includes one JSON object per progress event with
`event: "batch-progress"`, the variant `id` and `output`, and a `status`
of `compiling`, `recipe`, `rendering`, `render`, or `finished`. The
`recipe` and `render` events carry `progress`, and `finished` carries the
final variant `result`. Filter these events by their `event` field when
reading stderr, which also carries diagnostics and authoring logs.

Batch runs directly on macOS or Linux. `--concurrency` accepts 1–8 and defaults
to 1. The host caps active slots based on CPU and native memory, up to four.
Memory pressure at the warning level limits the batch to one slot. Each slot
owns at most one recipe step at a time. An AI step can run one
inference worker with a decoder and an encoder. A transformed render layer
can run a decoder and an encoder together. Shared source probes and the
recipe cache reuse work across slots. Cache keys depend on the relevant
source, ordered step parameters, and backend. Changes to layout, title, or
captions alone leave matching recipe steps reusable.

`--temp-bytes` (default 8 GiB) and `--memory-bytes` (default host native budget) divide
the batch budgets evenly across active slots. Recipe overrides may lower a
slot's limits. The temporary budget covers staging for recipes and renders,
including copied sources, layer intermediates, and the unfinished MP4.
Published outputs and completed cache entries consume persistent disk space.
For Professional Dialogue Mix, DeepFilterNet counts toward the slot’s native RSS
budget, and the temporary file-size limit applies while it writes its staged WAV.
OpenCut samples native child-process RSS with its bundled, unprivileged
sampler on macOS and with `/bin/ps` on Linux. It also caps FFmpeg
allocation sizes. If sampling fails, the render or recipe stops and
reports the error. TypeScript authoring runs with a capped V8 old-generation
heap. These limits have the granularity of process sampling, file limits,
and heap accounting.
Canvas allocations, shared process memory, and VideoToolbox driver
allocations contribute to system memory outside the native RSS budget.

Each batch MP4 and each parameterized single render stores an `opencut_build`
format tag with resolved parameters, definition and composition SHA-256
digests, effective processing and render settings, and recipe cache keys.
The batch record also gives the variant ID and its resource limits. Read
the record from `build` in a single render's JSON result or from
`variants[].render.build` for completed batch variants. Keep secrets out of
parameters since the tag travels with the output.

```sh
ffprobe -v error -show_entries format_tags=opencut_build -of json ./outputs/wide.mp4
```

## Performance benchmarks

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

### Revision benchmarks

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

## Professional Dialogue Mix

Use `opencut mix inspect <definition.sequence.ts> --json` on any mix for decoded AAC loudness, peaks, crest factor and an octave spectrum. Match the delivery flags `--audio-rate`, `--audio-channels` and `--audio-bitrate`. Use [effect chains](AUDIO_MIX.md#effect-chains) to compare revisions.

When `professionalMix` is enabled, use `opencut mix analyze <definition.sequence.ts> --json` to obtain editable automation and measured loudness without rendering picture. `render`, `preview --watch` and `preview clip` use the mix authored in the definition. See [mix settings, overrides and comparison options](AUDIO_MIX.md#delivery-and-inspection).

## Motion definition diagnostics

Use `doctor --json` to discover graphics capabilities and optional browser and
adapter readiness. `validate --json` lists custom executable graphics.
OpenCut keeps structured errors on stderr. Render a portable package from its
verified `opencut.bundle.sequence.ts` entry.

## Beauty and body reshaping

Use `opencut beauty --help` to see local backend discovery, analysis, target
inspection, binding validation, evidence generation, and cache removal.
Use the regular `preview` and `render` commands for effects authored in
a video recipe. Run `opencut beauty capabilities --json` to inspect the
normalized `parameters` and `skinOptions` schemas. See
[beauty setup and workflow](BEAUTY.md) and the
[glow preset example](BEAUTY.md#preview-the-glow-preset) for a parameter
file that accepts skin strengths from 0 to 100.
