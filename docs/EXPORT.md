# Export

Render a definition to MP4 with the CLI or SDK. The default uses the
definition's canvas and rate, H.264 video and stereo AAC. On Apple Silicon,
eligible timelines use the [Metal compositor](RENDERING.md) shared with
Live Preview. Encoder selection is independent of picture composition.

```sh
opencut render edit.sequence.ts --output final.mp4
opencut render edit.sequence.ts --output portrait.mp4 --width 1080 --height 1920 --fps 30000/1001 --quality maximum
opencut render edit.sequence.ts --output portrait-4k60.mp4 --width 2880 --height 3840 --fps 60 --codec hevc --encoder auto
```

`opencut render --help` lists the quality, resolution, codec, encoder, bitrate, audio
settings, `--no-subtitles`, and `--overwrite` options. A rate override
resamples the completed composition. Clip boundaries and source samples are
first selected on the authored timeline grid. H.264 exports flatten
transparency over black. The renderer supports SDR and does not promise
preservation of arbitrary source color spaces or HDR metadata. OpenCut
rejects composited picture inputs with HDR metadata or PQ, HLG, BT.2020, or
P3 color tags. Convert
these sources to BT.709 SDR before rendering. `render plan` reports the
input tags and matrix, the SDR RGB working space, and the BT.709 delivery
tags. Unknown tags use the existing SDR matrix heuristic.
Still-image ICC profiles are reported independently of these stream tags.
The SDR render assumes BT.709 RGB for the decoded photo. If the plan warns
about an embedded profile, convert a working copy to BT.709 SDR with a
color-managed tool before rendering. The standalone
[`process frames` command](CLI.md#upscale-an-image-sequence) converts embedded
ICC profiles to sRGB when upscaling numbered stills. This conversion applies
only to that preprocessing step.

For 3:4 delivery at 2880 × 3840, compose on a 3:4 canvas such as
1080 × 1440. OpenCut scales the finished canvas in the MP4 export and keeps
the composition and audio together. Custom output sizes allow up to
2880 × 3840 total pixels with even sides of at most 3840 pixels. The authored
canvas retains its existing limit. Ordinary output scaling adds no source
detail. Use a per-source [`superResolution` recipe](VIDEO_DEFINITIONS.md#ai-enhancement)
for AI enhancement and an
`interpolateFrames` recipe for 30-to-60 fps motion synthesis. Set the authored
timeline to 60 fps to sample those new source frames. For an approved 16:9
or 9:16 edit, the SDK's [4K60 delivery helper](SDK.md#4k60-delivery-variants)
builds a 60 fps composition and applies interpolation to selected shots.

## Choose delivery settings from the footage

If the destination has no fixed size or bitrate, start with a
[source-matched plan](CLI.md#match-source-video). For example, a 750 × 1000
camera stream at 10 Mbps gives a 750 × 1000 output and a 10,000 kbps video
target even if the edit includes larger photos. Set `--fps 60` only when
you need 60 fps delivery. Omit it to keep the composition rate.

```sh
opencut render plan edit.sequence.ts -o master.mp4 \
  --resolution source --video-bitrate source --fps 60 --json
```

Check `delivery`, `encoder.settings.rateControl` and `warnings` before
running the same command without `plan`. If source sizes differ, review
the suggested dimensions against the canvas aspect ratio. You can replace
`--resolution source` with `--width 750 --height 1000` and keep the bitrate
option. A crop or zoom can still enlarge individual shots at that size.

### Check movement on repeated frames

If a tracked shot jitters on a 60 fps timeline, add
`--source-samples --frames 72,73,74,75` to the plan, choosing frames around
the problem. Compare `sourceFrame` and `heldTranslation` in
[`shots[].cutSamples.frames`](CLI.md#read-only-render-plan). For example,
delivery frames 72 and 73 may both show source frame 36. If frame 73 has
`heldTranslation: { x: 1, y: 0 }`, the clip moved one composition pixel
right while the source picture stayed still. For tracking, try holding
the offset until the source frame changes. Preserve intentional camera
moves. Inspect the original frame at the same crop to check for motion
blur before adjusting the track.

## Plan and resume a long export

Keep the lesson, narration, effects and outro in one definition. Ordinary
timelines support up to 20 minutes and 128 clips. Full-program professional
mastering has a separate [10-minute limit](AUDIO_MIX.md#propose-and-apply-a-delivery-master).
A lower preview rate lets you review the same edit with fewer rendered frames.

```sh
opencut preview lesson.sequence.ts --watch --ui --fps 12
```

For a 16:9 lesson, run the plan from the project directory. Use an unused
output path and keep the same picture cache for the render and any retries.

```sh
opencut render plan lesson.sequence.ts -o lesson.mp4 --width 3840 --height 2160 --fps 60 --picture-cache .picture --json
opencut render lesson.sequence.ts -o lesson.mp4 --width 3840 --height 2160 --fps 60 --picture-cache .picture --json
```

Read the plan before starting the second command.

- Check `composition` and `delivery`. A 21,962-frame edit at 24 fps produces
  54,905 frames at 60 fps. The export repeats frames to preserve timing.
  Scaling the finished 720p canvas to 4K preserves its original level of detail.
- Check `pictureScheduling.losslessCache`. For this upscale, OpenCut caches
  1280 × 720 BGRA frames before scaling. If all 21,962 frames need
  composition, four bytes per pixel gives about 75.4 GiB of raw picture
  data. Identical ranges can share work even on the first render. Check
  `storage.components.pictureIntermediates` for your edit. FFV1 compression
  affects actual file sizes.
- Compare `storage.peakScratchBytes` with available space. Use `storage.stages`
  and `storage.filesystems` to locate the writes if the cache, scratch and
  output directories use different volumes. Paths on the same volume share
  free space. The peak estimate already includes the staged delivery.
- Use [`--scratch-budget-bytes`](CLI.md#read-only-render-plan) on both
  commands if you need a cumulative write limit. For example, writing and
  removing a 3 GiB file twice consumes 6 GiB of the allowance even if only
  one copy exists at a time. A plan below the available disk space can
  still exceed that write limit.

After an interruption, repeat the plan. Look for `status: "reuse"` with
`reason: "verified-cache-entry"` in `pictureRanges`. Run the same render
command to rebuild missing ranges and restart the final encode. If a
delivery already exists, check it before choosing a new output or using
`--overwrite`. On success, `storage.observed.accountedWriteBytes` reports
metered writes for that run. It does not measure peak disk occupancy.

## Render and publish

For a recipe that inherits the render profile, use `preview --quality quality`
to match the default export processor. Check the final render warnings
and review any flagged shots for changes to faces, text and fine detail.

Choose an output path in an existing directory. The renderer stages output in
the system temporary directory and publishes it after encoding and verification.
If the output is on a different filesystem, set `OPENCUT_SCRATCH_DIR` to an
existing scratch directory on that filesystem, outside the project and output
folders. An existing file is refused unless explicitly authorized with
`--overwrite`.
With overwrite enabled, failure or cancellation before the MP4 commit leaves
the prior MP4 in place. Sources are read only. Foreground cancellation uses
SIGINT or SIGTERM in the CLI, or an AbortSignal in the SDK. Forced termination
can leave a staging directory behind.

Probe errors identify the affected file and stage and include the tool's
exit status and diagnostic when available. A missing QuickTime chapter
track is reported as a warning when the probe succeeds and returns usable
stream metadata. The render still verifies decoded media before publication.

Use `opencut subtitles export edit.sequence.ts --output captions.srt` for a
sidecar. See the [definition format](VIDEO_DEFINITIONS.md) for supported
effects. Use the same `--quality` profile when comparing preview and export
for AI-processed media.

## Comparing export and preview performance

Local comparison against `061524ea` on Apple Silicon, Node 24.12 and pnpm
11.20. Both builds used the same machine, inputs and software encoder.
Times are median milliseconds after a warmup. Five samples for in-process
loops and Chromium, eleven alternating pairs for the final CLI measurements.
Each CLI call used a fresh process and output with warm filesystem caches.

| Work                                               | Original | Revised |
| -------------------------------------------------- | -------: | ------: |
| Ten export plans including completion and progress |   111.25 |    4.89 |
| 100 preview layer preparations at 480 × 270        |    21.49 |   10.47 |
| 100,000 black to white color samples               |    58.94 |   25.99 |
| Opening card export including process startup      |      985 |     964 |
| Opening card preview frame 20 including startup    |      648 |     628 |
| Live Preview launch to first loaded picture        |   641.95 |  621.66 |
| First eight keyboard steps                         |   230.19 |  205.64 |
| Repeated eight steps (third pass)                  |    66.66 |   12.60 |

For the first three rows, repeat the placement fixture in
`tests/integration/factory-performance.test.ts` with 2,000 placements,
one 12-frame range per placement and four workers. For each new
`ExportEstimate`, plan from authored visuals, finish every range as rendered
and observe 100 encoding updates from zero through 99 percent. Time the
three loops separately in one process per build, sampling color at
`(i % 100) / 100`. The aggregate counts, positions and color checksum
matched. Peak Node RSS across the loops increased from 74.4 to 88.6 MiB.
These are observed peaks for a fixed workload, not a limit on encoder or
browser memory. Snapshot reuse retains only the latest state.

The revised code processes about 2,045 dense plans per second versus 90.
The first short export comparison (1,102 vs 1,121 ms) showed no benefit.
Profiling showed substantial startup work before the media engine ran.
The CLI now reuses V8 bytecode in a private user cache directory where
available, respects Node cache settings and still isolates authored scripts.
On the final build the 48-frame `examples/video/opening-card.sequence.ts`
export rose from 48.73 to 49.79 fps including startup. All eleven paired
exports were faster (975–994 vs 954–969 ms). Compositing, encoding and
verification still run. This small gain does not imply faster long encodes.
Maximum Node RSS across measured exports was 297.0 vs 300.4 MiB, and across
preview frame commands 257.3 vs 260.0 MiB, excluding child processes.

Across all twelve pairs including warmup, SHA-256 digests matched for
decoded RGB24, signed 16-bit PCM, preview RGB24 and per-stream packet PTS,
DTS and duration. Both streams lasted two seconds. This checks timing and
pixels on the card. Audible speech sync needs separate listening.

For Live Preview, launch `preview --watch --ui --no-open --json` with a
320 × 180, 30 fps, 120-frame timeline and one 90-frame title. In an
already open headless Chromium instance with GPU disabled, load the URL,
wait for a decoded image, press Home and repeat four right arrows then
four left arrows three times. Wait for the expected loaded frame after
each key. The browser made four preview requests instead of nine across
24 steps. Four parked neighbours now fit this sequence. Larger pictures
still obey the 6,291,456-pixel limit on parked frames and the cache
reserves three leases for other activity.

### Sustained workloads and process memory

After moving bytecode out of disposable scratch storage, repeat the
opening card with both durations set to 720 frames at 1280 × 720, 24 fps.
One warmup and three alternating pairs took 7.086, 7.095, 7.096 seconds
originally and 7.066, 7.072, 7.076 seconds revised. Throughput was
101.5 vs 101.8 fps. Treat the small difference as essentially flat.
All eight renders matched on decoded picture, PCM and packet timing.
The same browser fixture run for 40 round trips (320 steps) took a
median 2,847 vs 618 ms, with 83 vs 4 requests and 643 vs 626 ms to
the first loaded picture (three paired sessions after warmup).

Sample the sum of resident memory for the entire process tree every
100 ms, including the media worker and Chromium descendants. Maximum
samples including warmup were 474.3 vs 476.4 MiB for the long exports
and 879.4 vs 862.0 MiB for browser sessions. Sampling can miss brief
peaks and shared pages can count twice. The extra cached neighbour stays
within the same pixel cap. Repeated revisits did not require more leases.

### Local workflow comparison

These measurements cover the earlier three-job Linux workflow. See
[CI and release checks](INSTALL.md#ci-and-release-checks) for the current
two-job workflow.

Timed the Linux development workflow's build and test commands locally
on macOS using isolated checkouts, cloned offline dependencies, the same
Rust build cache seed, two Vitest workers and local Chromium. These are
wall times, including staging and separate builds in **every** job.
Hosted runner provisioning, apt, network downloads and GitHub queue
time are excluded. The original serial run took 463 seconds. The other serial
run took 466 seconds of active work (236 through unit and fixture
checks plus 230 for generation, media, browser and delivery). The
latter resumed with a fresh fixture directory because the first one
was already present. The idle interval is excluded.
The revised runs took 289 and 277 seconds on the critical path.
Checks, media and browser jobs took 241/246/289 and 228/236/277 seconds
respectively. Parallelism lowers latency but increases total runner time.
The test step alone fell from 38 seconds in both original runs to 28
and 27 seconds with the built CLI reused.

Both revised runs passed Rust formatting, Clippy and workspace tests,
type checking, lint, formatting, 535 Vitest cases (531 originally),
fixture validation, 51 native media cases, 14 browser tests and the
48-frame software delivery check. The Linux-only thumbnail termination
test skips on macOS. Native coverage here means the development workflow
selection, not every release-only suite. The macOS arm64 package and
formula checksums passed, the unpacked CLI reported 1.10.0 and all 14
browser cases passed against that unpacked CLI, including scratch cleanup.
The cache test checks reuse through frame four and eviction at frame five.
No hosted run, installation or release is implied.

## Preflight and delivery checks

Use [layout assertions](VIDEO_DEFINITIONS.md#layout-assertions) to check
placement before encoding. Run [`render plan`](CLI.md#read-only-render-plan)
with the intended export options to check composition and delivery specs,
shot cadence, cache reuse, required encoders, available scratch space, and
collisions with an existing MP4 or delivery report.

**Check which files will supply the master.** Run the plan with the same
definition, parameters and output settings you intend to render. Save the
plan separately from the automatic report. This example assumes an existing
parameter file named `delivery.json` and an unused output path. Omit
`--params delivery.json` from both commands for a definition without parameters.

```sh
opencut render plan edit.sequence.ts --params delivery.json -o final.mp4 --json > final.plan.json
```

Inspect [`videoResolution`](CLI.md#video-resolution-and-enlargement) even if
`ok` is true. For a `VIDEO_UPSCALED` warning, start with the affected clip.

| What you see                           | What to check                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| The source is smaller than expected    | Check the selected asset path and parameters for a review copy. Switch to the full-size file and run the plan again. |
| `resizeScale` exceeds 1                | Inspect ordinary recipe resizes and the dimensions left by earlier crops.                                            |
| `compositionScale` exceeds 1           | Check the source window, cover fit, zoom keyframes and parent group transform at the peak frame.                     |
| The delivery is larger than the canvas | Check the canvas and output overrides. Scaling the finished picture cannot restore detail lost during composition.   |

If the enlargement is intentional, continue with the same settings.

```sh
opencut render edit.sequence.ts --params delivery.json -o final.mp4
```

Recheck estimates from pending recipes in `final.mp4.render.json`.
Keep the actual definition, its imports, parameter file, source versions and
both JSON files with the master. A later edit can point to different media.

For a fresh picture with approved audio, use the same audio options on
`render plan` and `render`. Choose based on what the approval covers.

- **The timeline mix must still match.** Use `--audio-from approved-review.mp4`.
  OpenCut checks that a fresh encode matches the approved AAC packets and timing.
- **The approved file supplies the final soundtrack.** Add `--audio-copy` to
  replace the timeline mix, even if it has changed. Review dialogue sync
  against the new cut. Equal duration alone cannot establish sync.

Both modes [verify the copied AAC](CLI.md#copy-an-approved-audio-mix)
before publication.

During rendering, the CLI reports the current stage, elapsed time and time
since the last progress update. A long animation can take more than ten
minutes. If the frame count keeps advancing, let it run. A transform stalls
when no frames move through the pipeline for ten minutes. See
[render progress and timeouts](CLI.md#encoder-selection-and-render-progress)
for the signals to check. The CLI reports **Ready** after verification and
publication.

**Stage ETA** covers the current operation. During composition, a stage ETA
of 50 seconds can mean another 50 seconds of picture work before encoding
begins. **Export ETA pending** means OpenCut needs observations from the
final pass before it can estimate when the file will be ready.

For automation, read [whole-export estimates](CLI.md#whole-export-estimates)
from stderr with `--json`. If `overall.estimatedRemainingSeconds` is null,
show the current stage and progress. Substituting `remainingSeconds` would
give a stage estimate. Track `overall.percent` within one `attempt` and check
the final process exit status before using the MP4.

Run `opencut review audit final.mp4 --definition edit.sequence.ts --json`
to check the delivered frames, joins and audio timing. Use the same
parameters and music selection as the render. Inspect `coverage` and
`evidence` before trusting a timing result. To watch flagged windows,
[turn audit findings into review marks](REVIEW.md#audit-a-delivery-and-retest-a-finding).

With an approved reference, [`verify export`](CLI.md#post-export-verification) compares the
MP4 with an approved preview by timecode, including when their frame rates
differ. It checks the full delivery frame clock and compares selected frame
pairs. Add `--scan-picture all` to flag black or static spans even when the
approved preview shares the problem. For a separate caption file, pass
`--subtitle-file captions.srt` or `--subtitle-file captions.vtt` with the
matching `--render-report final.mp4.render.json`. See
[how to follow up on a flagged span](REVIEW.md#trace-a-flagged-span).

Use `--audio-master` when
delivery requires the same encoded audio packets and timing. For an
intentional remix, use `--audio-checks` to measure silence by channel and
verify that retained dialogue and effects land at the expected times.
[Decoded audio checks](CLI.md#decoded-audio-checks)

When reproducing a previous delivery, render to a new path and
[compare the rebuild](CLI.md#compare-an-exact-rebuild) with the delivered MP4.
Use the approved preview separately if you also need a visual review.

```sh
opencut verify export rebuilt.mp4 --rebuild-against final.mp4 --compact --json
```

Keep the CLI's [delivery report](CLI.md#delivery-reports) beside the exported
MP4. For `final.mp4`, OpenCut writes `final.mp4.render.json` automatically.
Pass it to `inspect dependencies --render-report` to check the fingerprint
and inventory the files used by the definition and render. Check
`files[].purposes` before removing an old preview. A preview used with
`--audio-from` can still supply the master's soundtrack. If you have retained
a separate AAC track, [verify it during closeout](CLI.md#delivered-project-closeout)
and use its path on the next render. Keep the original report as evidence.
Use `--closeout --cleanup-plan` to review which recipe cache directories can
be rebuilt. Read the receipt diagnostics and run the dry run before applying it.

Use [`review export`](CLI.md#review-an-exact-export) to share an offline player
for the exact MP4 with timecoded checkpoints. Reviewers can download their
notes and check them against the next revision.

Revision planning and execution share the confirmed encoder selection for
the same delivery settings. Revision evidence uses the stream metadata
already read for the verified delivery. It checks the staged file identity
and scans the encoded packet timestamps and payloads before publication.
The publisher rechecks the verified stage before committing it, including
after any report preparation callback.
Approved picture or audio streams are read from private copies. When both
come from the same verified source with the same suffix, they share one
copy and a single input. OpenCut rechecks the approved paths before publication.

## SDR color across picture ranges

BT.470BG-tagged SDR input uses its BT.601 matrix coefficients. Preflight
reports the source tag and the matrix name passed to FFmpeg separately.

The compositor converts its full-range RGB surface to limited-range
BT.709 YUV once at the delivery size and uses centered 4:2:0 chroma.
Explicit placement keeps each color sample in the same position in
continuous renders and cached ranges. OpenCut stores lossless picture
ranges as FFV1 in Matroska. The cache key distinguishes two formats.

- Delivery-size YUV ranges carry the MP4's range, matrix, transfer,
  primaries and chroma placement.
- For [large upscales](#plan-and-resume-a-long-export), project-size BGRA
  ranges retain full-range RGB. The final encode scales the joined picture
  and performs the BT.709 conversion.

Concatenation restores timestamps and frame durations on the exact project
grid, including fractional rates such as 30000/1001. Existing NUT ranges
rebuild as needed. To replace a saved encoded picture version from the old
transport, render with `--picture-version save`.
See [picture reuse](CLI.md#reuse-picture-between-exports).

Run the continuous patch regression from a checkout with FFmpeg installed.

```sh
pnpm build:packages
pnpm --filter @opencut/cli build
node --import tsx --test tests/integration/cli-render-qa.native.spec.ts
```

The fixture uses stable shadows, highlights, neutrals and colored patches.
It compares one-pass, bounded, cold-cache and warm-cache software exports.
It checks FFV1 metadata and exact decoded YUV samples, then compares
decoded components across the lossily encoded paths and adjacent
boundary frames with an RGB tolerance of 4 out of 255. It also remuxes
the lossless data into the former NUT transport to show which tags the
local FFmpeg preserves. A hardware-capable macOS run encodes an actual
2160 × 3840, 60 fps HEVC MP4 with VideoToolbox, verifies its timing and
color, and checks an internal seam after a 192 × 256 comparison scale
with an RGB tolerance of 8 out of 255.

### Verify long exports from a checkout

After building OpenCut, run the [synthetic picture cache regressions](../tests/integration/picture-cache.native.spec.ts).

```sh
pnpm exec node --import tsx --test --test-name-pattern='upscaled delivery|long lesson' tests/integration/picture-cache.native.spec.ts
```

The long fixture checks the 4K60 **plan** against 89 GiB, then renders
at 128 × 72 to check all 54,905 timestamps and the audio cue at the outro.
The short fixture interrupts composition, resumes through the CLI and
compares every decoded 4K60 frame with a clean software export. Neither
test measures peak disk use for a full-length 4K60 render.

## Professional audio delivery

When encoding a professional mix, OpenCut measures and normalizes the full
composition and checks the decoded AAC true peak before publication.
[Direct audio copy](CLI.md#use-the-approved-file-as-the-soundtrack) preserves
the approved AAC without applying those mix settings. See
[delivery targets and controls](AUDIO_MIX.md#delivery-and-inspection).
