# OpenCut architecture

The source of truth is a TypeScript [video definition](VIDEO_DEFINITIONS.md).
A compile reads the definition and probes the referenced media, validates the
result against the timeline model, and binds a render plan. The in-memory
snapshot is immutable. Before decoding media, preview and render verify its
identity and stage a private copy for the duration of the operation.
Within an export or Live Preview session, paths with the same verified file
identity and suffix can share a copy. Before publishing, OpenCut checks each
staged source and its authored path
again before publishing the verified delivery.

- `@opencut/shared` holds platform-neutral time, color, compositing, transition,
  and animation primitives.
- `@opencut/core/video` is the Node entry for compiling, inspecting, previewing,
  watching, and rendering definitions. The timeline evaluator and
  render planner are shared by all these operations.
- `@opencut/media` runs FFmpeg and ffprobe, prepares generated layers, mixes
  audio, and publishes completed output. It also provides standalone media
  processing and the optional dialogue-separation backend. Its bundled Rust
  media engine runs decoded-frame verification, presentation indexing and
  analysis for audio-dependent graphics, and dialogue profiling. A Rust Node
  addon handles exact timeline sampling, revision planning and RGB frame checks.
- `@opencut/sdk` exposes the definition workflow. The CLI uses the same core
  functions and coordinates the workers for each foreground render.

Source inspection uses a bounded queue for snapshot and probe work before
recipe execution. Results retain asset order. A failed probe stops new
admissions and the compiler drains active probes before returning the first
error in that order.

## Native execution

New engine, media, and CLI logic belongs in Rust. TypeScript is the authoring
interface for `.video.ts` declarations, React and SVG widgets, and animation,
with runtime adapters connecting Node and the graphics renderers to Rust.

Node loads executable TypeScript definitions and resolves their imports, parameters,
and assets. Each authored evaluation gets a fresh worker, which owns the local
module graph and terminates before compilation returns. Cancellation or a
ten-minute evaluation deadline stops a pending or CPU-bound script.
Plain definitions can load without starting the parameter-schema library in
the worker. Authored parameter builders still use the same schema validation.
Source identity checks use the same file and error contracts in the authoring
worker and the renderer. The authoring worker loads those checks without
loading media-process accounting.
TypeScript validates the project and assembles the render plan,
including layer ordering and mix routing. Rust validates delivery dimensions
and resolves the output frame grid from the exact composition rate and
half-open project range. Preflight, preview, and export use this calculation
before preparing media. Compilation
keeps one immutable, source-bound plan for execution and preflight. Public
SDK render queries return detached copies. The first inspection of a compiled
revision builds native timeline indexes that subsequent inspections reuse.
Preparing audio-dependent
graphics derives their cache keys for each request and leaves the compiled
revision intact. Rust checks subtitle timing in one pass, groups overlapping
cues, and assigns display lanes on exact boundaries. TypeScript applies the
authored typography.
React components
render in Chromium, including inline SVG. Standalone SVG uses its browser-free
rasterizer. The renderer passes completed surfaces to the media pipeline.
For direct built-in templates, the browser keeps a surface-local snapshot of
the placement props. The immutable layer identifies the snapshot for all its
samples. Newly built template bundles advertise support to the renderer so
older portable bundles keep their per-frame prop transfer.

The bundled Rust Node addon provides synchronous timeline operations for the SDK,
the planner, and the renderer. It compares rational times, maps clip source
positions, snaps to the project frame grid, selects active clips and transitions,
and finds keyframe segments. Render planning and source review share the exact
source mapping before converting to FFmpeg's integer nanosecond clock.
The media adapter validates retimed ranges and audio fades in Rust against
the same rational render clock used by preflight and execution.
During execution, the Rust kernel plans each audio clip's timeline and source
sample windows, fade edges, and gain keyframes in one batch. Dialogue analysis,
the wet mix and the comparison mix read those same 48 kHz positions.
TypeScript shares the interpolation and easing
functions with the authoring and graphics code. The addon applies color grades
directly to the renderer's RGBA buffer and preserves the alpha channel. It also
partitions picture cache ranges in layer order, identifies changed intervals
between revisions, and chooses which coded picture ranges to copy or re-encode.
When ranges need rendering, they share an indexed list of authored picture
inputs. Range selection includes active transition members in their original
layer order. Each quick-preview range applies its composition scale once.
Cache keys still include the original layer order, graphic identity, and font
raster. Export review compares decoded RGB frames through the same addon.

The Rust picture engine is the default for previews, watched playback, cached
ranges and exports. The Node adapter supplies pinned media paths and requests
widget, SVG and text raster surfaces. The addon schedules decoders on the
project grid, assembles the layer stack, and drives transforms on the existing
Skia canvas. The worker runs FFmpeg for decoding, blending, color conversion
and encoding. It owns both sides of transformed-layer codec pipes and
supervises the codec processes as a group. The renderer stages held transformed
titles, still images, freezes, and static graphics directly as lossless PNGs.
For moving footage, Rust can bound the visible rectangle and its antialiased
edges for the whole layer. This also covers animation when translation and
scale stay between authored keyframe values. The rectangle accounts for all
rotation angles when rotation is animated. Skia draws using project
coordinates, and the encoder reads only that rectangle. Composition places
it back at the same integer origin. Transitions and transforms with uncertain
coverage use the full-canvas lossless path. Bounded overlapping stacks use
lossless canvas intermediates to preserve blending.

Picture cache entries are materialized in timeline order through the shared
media cache transaction. Rust verifies the packet count of new ranges and
builds the lossless playlist in timeline order. A range worker takes the next
pending range as soon as its current range is verified, even when an earlier
range is still rendering. A failed range stops admission and cancels active
siblings before cleanup. The legacy reference uses the same
materialization flow and produces compatible cache entries and delivery
reports.

The Rust media engine executable accepts a typed request with the OpenCut release,
protocol version, optional FFmpeg allocation limit, and job. A picture render
reads its length-prefixed plan from the owner pipe with a 4 MiB limit. The
pipe stays open until the job ends or is cancelled. Graphics audio jobs
stream mono 48 kHz float PCM through a reusable ring buffer and FFT plan. The
frame index streams decoded timestamps in the demuxer time base, and frame
verification counts decoded frames before TypeScript verifies the final stream
metadata. Encoded picture inspection streams ffprobe packet records, checks
presentation and decode timing, and produces the same hashes as existing delivery
reports. Picture revision can also check which H.264 or HEVC packets begin
independently decodable ranges. Summary requests transfer only hashes and counts,
while revision requests can include the detailed packet index.

For audio delivery checks, the worker streams ffprobe packets in demux order
and returns comparisons by audio track, including exact clock comparisons
across different stream time bases. The probe requests only the fields needed
for the comparison, so stream tags such as handler names stay out of the
packet parser.

Dialogue profiling streams K-weighted stereo PCM into 100 ms windows. The addon detects speech phrases and computes
dialogue leveling and music ducking on the existing 48 kHz sample grid. The
mix passes authored gain samples into the analysis, and FFmpeg applies the
resulting automation.

Audio feature rows use little-endian float32 values with a 64 MiB response limit.
The frame index carries integer PTS, duration, and relative presentation ticks
with a 32 MiB limit. Node owns each completed response and retains it for the
caller or existing cache. The Rust worker and its codec children share a private process
group. Node enforces cancellation and timeouts, can sample that group's memory
under the render budget, and keeps an owner pipe open. On Linux and macOS,
Rust samples active process groups and standalone workers together without
starting a process. The sampling work runs off the Node event loop.
On cancellation or parent exit, owner-pipe EOF makes the Rust worker stop
and reap its children. A watchdog terminates the private process group if
work fails to stop. Tool diagnostics remain on stderr.
Ordinary codec jobs block until the child exits. The owner can still signal
the child while waiting and keeps the PID reserved until reaping completes.
When a bounded reader rejects probe output, the owner reaps the producer
before closing the read pipe so the original result reaches the caller.
A native memory budget failure stops all processes owned by that render,
including work that started during the sample. The failed render rejects
subsequent media operations and holds back the staged output.
Software and vendor recipe jobs use this owner and enforce their deadline
and combined child RSS limit in Rust. Vendor jobs connect the decoder, model
worker, and encoder through frame pipes and a separate scene timing pipe. A
startup error or failed stage stops and reaps the other stages. Recipe children
inherit the lower of the recipe and enclosing render file limits.
The renderer still meters cumulative scratch writes at the job level.
During Live Preview, recipe materialization and playback rendering run
under the same per-operation render policy. The session separately accounts
for its retained source snapshots and playback media.
Rust derives the default worker and memory limits from host capacity. On
Linux it caps them at the CPU availability and the smallest visible cgroup
v2 memory limit. The system report still shows installed memory separately.
Embedded video samples can share short native PNG windows within one render
of a pinned source. The worker selects covering frames using integer PTS and
uses the next observed PTS as the exclusive cache boundary. The renderer
can request a single frame when a window is unavailable.

A short-lived executable fits these jobs because each consumes one
prepared source and produces a bounded result. It links against the
system runtime and uses the same FFmpeg and ffprobe on PATH as OpenCut.
Homebrew ships the worker and the Node addon with OpenCut. Source builds use
Cargo and lock dependency versions in `Cargo.lock`. Changing FFT implementations changes
the audio analysis key, so graphics rebuild with the matching features.
See [performance benchmarks](CLI.md#performance-benchmarks).

## Live Preview

The CLI owns a loopback Rust service, which starts a separate Node rendering
adapter. The app ships with the release and runs without a development server.
Rust owns file events and fallback polling, generation checks, timeline diffs,
render priority, resource leases, HTTP byte ranges, and the SSE snapshot stream.
Each session uses an unguessable URL and checks the request host and origin.

The isolated authoring worker evaluates the definition once per generation.
The adapter sends a declared timeline before resolving graphics or media, then
compiles the same definition into a renderable snapshot. Live Preview and SDK
watch share a scoped Rust filesystem watcher. Events check affected paths
and directory subscriptions are reference-counted. A background scan
recovers from missed events and missing paths. Publication checks the
candidate's source stamps again while the session continues serving requests
for retained revisions. Still frames, short windows, and full playback
reuse the same pinned source files for each revision. The browser can keep a
previous generation in view while a candidate resolves. Each tab switches its
media, timeline, and playback position together once the matching still or
audio/video window is ready. The adapter reserves storage before copying a
snapshot and shares prepared probes for retained, identity-checked sources.

Rust compares the old and new timelines using item IDs, placements, and source
ranges. The browser uses that comparison to animate the timeline when it
switches revisions. It indexes clip ranges once per timeline and mounts the
rows and clips near the viewport. Visible nodes persist through scrolling
and zooming, and playhead changes update active clip membership.
Visible timeline clips request thumbnails and waveforms
from the revision they display. The session resolves those requests against
retained revisions, so one tab can keep browsing an earlier timeline after
another tab switches. An admitted decode holds its own lease until it finishes.
The service shares in-flight work and bounded cached results across retained
revisions that use the same pinned source, stream, and sample or range.
A shared decode remains active while any request is waiting. When the last
request disconnects, the service cancels the decode and keeps its slot until
the codec has stopped. A full request queue returns a retryable response.

The thumbnail decoder uses the same exact presentation clock as embedded
video. It requests the covering tick on the selected stream and checks from
the source start if seeking into a gap returns a later frame. Nearby
thumbnails of the same pinned stream share a bounded presentation index.
Each window ends at its last verified tick, which serves as the exclusive
guard. Requests outside that coverage trigger a new probe. The waveform
decoder reads stereo audio at 48 kHz over the trimmed source range and keeps
the largest sample magnitude across both channels in each display bin.
Thumbnail and waveform codecs have separate concurrency limits and timeouts.
A request waiting for a shared presentation index holds its source lease
until it finishes. Codec admission starts when the request can launch a process.
Each admitted decode owns its process group. On cancellation or timeout, it
reaps the child before releasing the source lease and concurrency slot. Session
shutdown drains these jobs before releasing the private source directory.
When the render adapter disconnects, Live Preview stops admitting clip decodes
from that adapter and lets accepted jobs release their leases. It clears the
workspace before starting the replacement, while continuing to serve retained
media from the session.
On Linux, the kernel also stops an active codec if the preview service is
killed before it can drain its jobs.
The browser retries visible clip media after a timeout or codec failure, with
delays up to one second. Preview playback and export use the shared renderer.

Interactive frames and nearby playback windows can cancel background full
playback rendering. Visible clip codecs also take priority over that background
work. The session waits for an in-flight full render to stop before admitting
those codecs, then retries full playback after the clip burst ends. Exact frames
and short playback windows can still run alongside clip decodes. A playing tab
can lease and buffer one next window.
The browser promotes it at the exclusive end frame of the current window
when it still belongs to the displayed revision. A seek or revision switch
releases the abandoned staging resource. Media outputs are immutable and identified by the resolved
render plan, source snapshots, profile, and frame range. A tab's lease or an
active byte-range transfer protects a file from eviction. When protected files
temporarily block a full playback result, the service discards that result and
uses its size to decide when to retry. Stills and short windows keep priority.
The Rust owner closes the adapter pipe on exit so the render cancellation chain
can stop the authoring worker and codecs.

## Snapshots, caching and publication

A watch scopes its temporary media copies and rendered preview to a single
definition. It observes source, imported modules and referenced media. Failed
or superseded builds cannot publish over the last valid preview. Export pins
the selected revision's source copies for the duration of the render. The
watcher removes superseded copies after the last export using them finishes.

Foreground renders can cache lossless picture ranges on the project frame grid.
A range key describes its ordered visual layers and source samples in local
time, so moving the range preserves its key when its picture stays the same.
The renderer checks visual source identities on cache hits. It assembles the
ranges on the project clock before output frame-rate conversion, mixes audio
from the current plan, and encodes the MP4. Export preflight checks the plan
and required encoders. Render execution materializes the cache entries.
See [picture reuse between exports](CLI.md#reuse-picture-between-exports).

The CLI coordinates the verified MP4 and its delivery report under a
destination lock shared across recipe caches. It stages the report on the
output filesystem, then publishes the report and commits the MP4. A failed
MP4 commit restores the prior report or removes the new report. Publication
uses separate filesystem operations, so a forced stop between them can
leave a mismatch. Picture revision checks the report against the MP4
fingerprint before reusing packets. See [delivery reports](CLI.md#delivery-reports).

A batch compiles each TypeScript variant in a fresh worker and passes the
immutable composition to the shared renderer. Variants share source probes
and recipe cache entries. Each slot owns its temporary render files and
publishes its MP4 independently. The MP4 carries its own resolved parameters
and build record. See the [batch CLI contract](CLI.md#batch-rendering).

Asset resolution checks each recipe against its source and estimates the
output of each step. The processing pipeline materializes referenced assets
and probes each completed step before binding the timeline. A recipe is an
ordered chain of single-output steps. A step key includes the source content
hash or its predecessor’s key and output hash, plus the probed input metadata,
step parameters and format, and the FFmpeg and ffprobe build versions. AI
steps resolve the inherited or authored profile before cache lookup. Their
keys include effective quality, the algorithm and settings, the VideoToolbox
worker fingerprint, chip, and OS version. Equivalent prefixes share results
across assets and processes. Timeline-only edits leave those keys intact.

A SQLite writer lock per cache shard coordinates foreground processes. Only
one writer can encode or repair a particular entry. FFmpeg writes to a private
attempt directory within the staging directory for its key. OpenCut probes
the output, rechecks the input identity, and publishes the output and its
checksum receipt together with a directory rename. Aborted work removes its
stage. A guard stops the encoder process group if the build process exits
unexpectedly. A retry adopts an abandoned attempt if its committed receipt
matches the output checksum. Otherwise it discards the stage and starts a
fresh attempt. Repair and staging cleanup preserve unexplained files, symlinks,
and hard-linked artifacts. A blocked repair can use a separate recipe cache.
The AI recipe worker
receives decoded pixels and presentation timestamps through bounded pipes.
Interpolation keeps two input surfaces and one output surface. Video
super-resolution keeps the current and previous input and output surfaces.
Temporal denoising bounds its window by the model's reference counts and
the configured frame limit. The FFmpeg decoder, worker and encoder share
the step's process group and lifecycle. Watched revisions
pin copies of their final derived assets just as they pin unprocessed sources.
