# Export

Render a definition to MP4 with the CLI or SDK. The default uses the
definition's canvas and rate, H.264 video and stereo AAC.

```sh
opencut render edit.video.ts --output final.mp4
opencut render edit.video.ts --output portrait.mp4 --width 1080 --height 1920 --fps 30000/1001 --quality maximum
opencut render edit.video.ts --output portrait-4k60.mp4 --width 2880 --height 3840 --fps 60 --codec hevc --encoder auto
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
color-managed tool before rendering.

For 3:4 delivery at 2880 × 3840, compose on a 3:4 canvas such as
1080 × 1440. OpenCut scales the finished canvas in the MP4 export and keeps
the composition and audio together. Custom output sizes allow up to
2880 × 3840 total pixels with even sides of at most 3840 pixels. The authored
canvas retains its existing limit. Ordinary output scaling adds no source
detail. Use a per-source `superResolution` recipe for AI enhancement and an
`interpolateFrames` recipe for 30-to-60 fps motion synthesis. Set the authored
timeline to 60 fps to sample those new source frames. For an approved 16:9
or 9:16 edit, the SDK's [4K60 delivery helper](SDK.md#4k60-delivery-variants)
builds a 60 fps composition and applies interpolation to selected shots.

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

Use `opencut subtitles export edit.video.ts --output captions.srt` for a
sidecar. See the [definition format](VIDEO_DEFINITIONS.md) for supported
effects. Use the same `--quality` profile when comparing preview and export
for AI-processed media.

## Preflight and delivery checks

Use [layout assertions](VIDEO_DEFINITIONS.md#layout-assertions) to check
placement before encoding. Run [`render plan`](CLI.md#read-only-render-plan)
with the intended export options to check composition and delivery specs,
shot cadence, cache reuse, required encoders, available scratch space, and
collisions with an existing MP4 or delivery report.

When the picture needs a full render and the dialogue and music are already
approved, pass `--audio-from approved-review.mp4` to both `render plan` and
`render` alongside the desired picture settings. OpenCut checks that the mix
matches before encoding picture and verifies the copied AAC before publishing
the master. [Copy an approved audio mix](CLI.md#copy-an-approved-audio-mix)

During rendering, the CLI reports the current stage, elapsed time and time
since the last progress update. A long animation can take more than ten
minutes. If the frame count keeps advancing, let it run. A transform stalls
when no frames move through the pipeline for ten minutes. See
[render progress and timeouts](CLI.md#encoder-selection-and-render-progress)
for the signals to check. The CLI reports **Ready** after verification and
publication.

For automation, read [whole-export estimates](CLI.md#whole-export-estimates)
from stderr with `--json`. A temporary encode can reach 100% while a
picture revision still has ranges to verify. Track `overall.percent` within
one `attempt` and check the final process exit status before using the MP4.

Run `opencut review audit final.mp4 --definition edit.video.ts --json`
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

Keep the CLI's [delivery report](CLI.md#delivery-reports) beside the exported
MP4. For `final.mp4`, OpenCut writes `final.mp4.render.json` automatically.
Pass it to `inspect dependencies --render-report` to check the fingerprint
and inventory the files used by the definition. Add `--closeout --cleanup-plan`
to review which recipe cache directories can be rebuilt. Read the plan's
receipt diagnostics and run the dry run before applying it.
[Delivered project closeout](CLI.md#delivered-project-closeout)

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
continuous renders and cached ranges. Lossless picture ranges are
FFV1 in Matroska and carry the same range, matrix, transfer, primaries
and chroma placement as the MP4. Ranges cached with the previous
chroma behavior rebuild under a new key. Concatenation restores timestamps and frame durations on the
exact project grid, including fractional rates such as 30000/1001. It
then passes the normalized samples to the encoder. Existing NUT ranges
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

## Professional audio delivery

Mix-enabled definitions measure and normalize the full composition before encoding. OpenCut checks the decoded AAC true peak before publishing the export. See [delivery targets and controls](AUDIO_MIX.md#delivery-and-inspection).
