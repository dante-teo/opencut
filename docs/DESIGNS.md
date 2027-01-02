# Authoring and design specifications

Design a shot in its own coordinate system, give revisable elements stable IDs and express dependencies in the timeline. Check framing, readable text, sound and motion at delivery size. Use the [product guide](PRODUCT.md) for review and export.

[Video as code](#video-as-code) · [Named timing across frame clocks](#named-timing-across-frame-clocks) · [Direct a shot](#direct-a-shot) · [Sample a movement](#sample-a-movement) · [Graphics](#graphics) · [Motion compositions](#motion-compositions) · [Roll and impact](#roll-and-impact) · [Cut an external animation by shot](#cut-an-external-animation-by-shot) · [Professional Dialogue Mix](#professional-dialogue-mix) · [Audio candidate selection](#audio-candidate-selection) · [Beauty and body reshaping](#beauty-and-body-reshaping)

## Video as code

Start with the [channel project guide](PRODUCT.md#a-channel-in-one-opencut-project). Target paths below refer to files inside a project with an `opencut.json` manifest.

Author reusable `.shot.ts` targets and complete `.sequence.ts` edits inside a channel project. OpenCut
compiles the definition to an in-memory project and uses the shared timeline
evaluator, compositor, and audio mixer.

### Verify an audio revision

Keep the factory identity outside the definition. Inspect the compiled revision with the same parameters used for rendering. Retain its revision ID and explicit scope with both render records. After changing a clip, stage, bypass or automation curve, inspect again and regenerate both records. Use [audio verification](#audio-verification) to compare the same range against the saved revision. Live Preview remains read-only.

### Run the example

With the installed CLI, start with the [opening card](../examples/video/opening-card.sequence.ts)
and see [how to inspect, preview and render it](#inspect-preview-and-render).
The opening card needs no input media.

For dialogue-driven edits, see [semantic timing](ARCHITECTURE.md#semantic-timing) and the [revisable coffee demo](../examples/video/coffee.sequence.ts).

#### Checkout examples

The [showcase](../examples/video/showcase.sequence.ts) renders a 20-second
video using the repository's synthetic media fixtures. Run the
commands from the checkout root with Node 24.12+ within 24.x, pnpm 11.20.0, and
FFmpeg and ffprobe on PATH. Run `pnpm fixtures:generate` once if the fixture
directory is absent.

```sh
pnpm build:packages
pnpm --filter @opencut/cli build
out="$(mktemp -d tests/fixtures/generated/showcase-XXXXXX)"
node apps/cli/dist/index.js validate examples/video/showcase.sequence.ts
node apps/cli/dist/index.js inspect examples/video/showcase.sequence.ts --json
node apps/cli/dist/index.js preview frame examples/video/showcase.sequence.ts --frame 96 --output "$out/preview.png"
node apps/cli/dist/index.js render examples/video/showcase.sequence.ts --output "$out/showcase.mp4"
ffprobe -v error -show_streams -show_format "$out/showcase.mp4"
```

Use `opencut` in place of `node apps/cli/dist/index.js` if the executable is
on PATH. The definition argument and output path resolve from the invoking
directory. Source paths in authored definitions resolve from the definition
file's directory, using the target directory if the file is reached through a
symlink. Output files must be new and their parent directories must exist.

### Author a definition

Import `defineVideo` from `@opencut/sdk` and default-export the
result. The installed CLI resolves this import to its bundled
SDK when the project has no local SDK. Node 24.12+ within 24.x runs the file
with native type stripping. Use ESM and
erasable TypeScript syntax. OpenCut evaluates the entry module once per
compilation as trusted local code. The default export can also be a promise
that resolves to a definition. Relative and absolute local ESM imports are
evaluated afresh, including dynamic imports made while that promise resolves.
Bare package imports use Node's normal module cache. The CLI validates the
resolved value at runtime. The TypeScript compiler can check the authoring type
separately.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  name: 'Opening card',
  canvas: {
    width: 640,
    height: 360,
    frameRate: { numerator: 30000, denominator: 1001 },
    durationFrames: 600,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      clips: [
        {
          at: 0,
          duration: 540,
          text: { content: 'Opening card', fontSize: 54 },
        },
      ],
    },
  ],
});
```

The optional top-level `name` defaults to `Untitled video`.

- `canvas` requires width, height and an integer or rational frame rate. Set
  `durationFrames` to include an exact trailing gap. Omit it to derive the
  length from the last clip or subtitle. Set `durationFrames` explicitly for
  audio-only or blank canvases. `backgroundColor` accepts `#RRGGBB`, `#RRGGBBAA` or `transparent` and defaults
  to black.
- `assets` maps IDs to `{ path, kind }` for video, audio and images. Paths use
  forward slashes and resolve from the definition. An optional asset `name`
  and `provenance` preserve the display name and license attribution. Use
  `kind: 'graphic'` for [graphics](#graphics). For custom pixels, choose
  [`renderer: 'provider'`](#typescript-frame-providers) for a
  browser-based TypeScript function or [`renderer: 'external'`](#external-frame-renderers)
  for a trusted local script. Declare its input files in `resources` and
  place the asset on a video track. Use a separate audio clip for sound.
- `tracks` lists tracks in bottom-to-top order. A `video` track can contain
  video, still images, graphics and text in the same lane. An `audio` track can use an
  audio file or a video's audio stream. The `image` and `text` track types
  remain available for single-kind layers. Use `volume` and `muted` on video
  and audio tracks.
- Every clip has an `at` position and either an `asset` ID or a `text` object.
  Use `sourceIn` (default zero) and exclusive `sourceOut` for an exact source
  range. Images and titles also accept `duration` in place of both source points.
  All four timing fields take integer project frames or an exact seconds
  object such as `{ "numerator": 1001, "denominator": 24000 }`. Playback length
  is the source range divided by rational `speed` (0.25×–4×, default 1×).
  Use `speed` only on timed media. For a still, change its display length
  with `duration` or a source range. See [retiming stills on a video track](ARCHITECTURE.md#retiming-stills-on-a-video-track)
  and [speed ramps for timed media](ARCHITECTURE.md#source-time-maps-and-ramps).
  Titles and subtitles are visible on project ticks within their exact
  intervals. Title animation remains relative to the authored start.
- Visual clips accept `visual` with center-relative `x`, `y`, `scale`,
  `rotation` and `opacity`. Media accepts `fit`, `sourceWindow` in source pixels, and fractional `crop` insets.
  `keyframes` maps x, y, scale, rotation and opacity to arrays of
  `{ time, value, easing }` using the [easing rules](#visual-keyframe-easing).
  Key times are rational seconds from the clip's timeline start. Editing only
  the source in point or speed in the definition leaves those offsets intact.
  Keys must fit within the resulting playback duration.
- Media grading takes all six fields in
  `grade: { exposure: 0, temperature: 0, tint: 0, contrast: 1, saturation: 1, curve: [] }`.
  That example is neutral. Contrast and saturation range from 0 to 3.
  Supply interior curve points as `{ input, output }` with increasing
  inputs between zero and one. OpenCut supplies the endpoints.
- To process the combined signal from several tracks, give each participating
  track the same [`audioBus`](#shared-track-effects). For example,
  one limiter can control the peak when two speakers talk at once.
- Clip audio accepts `volume`, `muted`, `fadeIn`, `fadeOut`, `gainKeys` and
  `effects`. Fades take a project-frame count or an object with rational
  `duration` and optional gains `from` and `to`. `gainKeys` holds
  `{ time, value }` pairs with linear interpolation. Both envelopes use
  clip-local timeline time. Use `detachedAudio: true` on a video asset's
  audio-track clip to pad short audio to match
  picture. Mute the picture clip to avoid mixing its audio twice.
- `text` requires `content` and supports font size, weight, alignment, wrap
  width, rotation, emphasis, color, stroke, shadow, background and canvas
  fill. Define a named font under `fonts` with `{ path: "fonts/title.ttf" }`
  or `{ data: "BASE64" }` and set `font` on the text or subtitle style.
  Styles also accept inline `embeddedFont` data and a `fontFamily` name.
  OpenCut embeds TTF and OTF files up to 2 MiB. Text without a specified font
  uses the bundled font.
- `subtitles` is a `{ style, cues }` object. Cues take a stable `id`,
  `text`, `start` and exclusive `end` in rational timeline seconds, plus
  optional `style`, `pop`, `emphasis` and `words`. Each word has a UTF-16
  text range `[from, to)` and rational `start` and `end` measured from the
  cue start. Cues render above the regular tracks.
- `transitions` holds records with `id`, `kind` and `frames`.
  A `cross-dissolve` references explicit clip IDs in `from` and `to`
  and joins adjacent photos or video clips on the same video track.
  A timed video needs usable source frames on its side of the cut.
  Photos and freeze frames can extend through the dissolve. Dialogue and
  other clip audio retain their original timing. `fade-in` and `fade-out`
  reference `clipId` and apply within its picture interval without source handles.
- Freeze an existing image by placing it as a still clip. To hold a source
  video frame directly, declare
  `{ "path": "media/clip.mp4", "kind": "image", "freezeFrame": { "numerator": 3, "denominator": 2 } }`
  as an asset. Time zero is the start of the video stream. OpenCut uses the
  source frame covering that time and treats it as an image with no audio
  for the clip's full duration. Clips that hold the same source frame share
  one temporary PNG per preview or export and can apply different styling.

#### Require the complete source picture

```ts
assets: {
  behindTheScenes: {
    path: 'media/behind-the-scenes.mp4',
    kind: 'video',
    requireFullPicture: true,
  },
},
```

OpenCut checks that the planned picture samples include every decoded
frame of the original. Picture placements of the same original can jointly
satisfy the assertion. Audio-only placements contribute zero picture frames.
Repeating frames for a higher delivery rate preserves coverage. A recipe
placement without verified original-frame correspondence can leave the
result `unverified`.

Use `true` to block known omissions. Use `requireFullPicture: 'strict'` when
delivery also requires proof of coverage. For example, a recipe that changes
the frame rate can leave the original frame mapping unknown. In that case
`true` allows delivery and `'strict'` blocks it. Check the plan at the intended
output rate. An overlay may still hide a sampled frame.
See [coverage in validation and preflight](PRODUCT.md#full-source-picture-coverage).

#### Frame a source window

Set `visual.sourceWindow` on a video or still-image clip and specify
`visual.fit` as `contain`, `cover` or `stretch`. For a 1200 × 1600 source,
this places the left 900 pixels of the full-height image on a 9:16 canvas.

```ts
{
  id: 'left-framed',
  asset: 'two-person-shot',
  at: 0,
  sourceOut: 120,
  visual: {
    sourceWindow: { x: 0, y: 0, width: 900, height: 1600 },
    fit: 'cover',
  },
}
```

The window uses integer source pixels with a top-left origin and
exclusive right and bottom edges. It must fit inside the oriented image
after media recipes. Sample aspect ratio affects fitting, while the window
is measured on the source pixel grid. `contain` fits the whole window,
`cover` fills the fitting box by trimming around the center, and
`stretch` fills the box independently along both axes.

`opencut timeline inspect edit.sequence.ts --frame 60 --json` includes a
`framing` object for active media with known source dimensions. It reports
the resolved `sourceWindow`, the axis-aligned `destinationBounds` in
project pixels after the clip transform and before canvas clipping, and
`visibleSourceRegion.polygon`. The polygon vertices are in oriented
source-pixel coordinates. A rotated clip cut by the canvas can yield
more than four vertices. An empty polygon means no geometric intersection
or zero opacity. This geometry measures the clip against the canvas and
excludes transition effects, masks, and occlusion by other layers.

#### Visual keyframe easing

Each animated property holds a nonempty array of keys in strictly increasing
clip-local time. Channels are `x`, `y`, `scale`, `rotation`, and `opacity`.
Times extend from zero through the clip's duration, inclusive. The nearest
key holds outside the channel's key span. Rotation interpolates the specified
numbers directly, so 0 to 360 is one clockwise turn.

A key's easing applies to the segment that follows it. Use `linear` for a
constant rate of change. The named `ease-in`, `ease-out`, and `ease-in-out`
curves use quadratic easing. For a custom curve, use
`{ type: 'cubic-bezier', x1, y1, x2, y2 }` or
`{ type: 'spring', mass, stiffness, damping, duration }`. Spring duration
sets the simulated interval in seconds. Property limits apply after sampling.

An optional `curve: [from, to]` selects a strictly increasing subrange of
`[0, 1]`. A saved [motion-graphics trim or split](PRODUCT.md#react-and-svg-graphics)
may include `curveAmplitude` to retain the shape of the easing segment and
`curveValue` to retain an unclamped sample at a new keyframe. For example, a
spring can pass above opacity `1` while the visible opacity stays at `1`.
Keep these fields when copying edited keyframes to preserve that motion.

#### Evaluation order

Media recipes run first on the asset. The compositor selects and orients
the resulting source frame, crops `sourceWindow` if present, then grades
and fits the media on the canvas. Legacy `visual.crop` insets mask the fitted
layer. For fixed, unrotated, square-pixel 4:2:0 video with one source pixel
per canvas pixel, the renderer can take the visible region before applying
the transformed-layer decode cap. This preserves visible source detail on
oversized inputs. The affected picture cache ranges get new keys.
Rotation uses the fitted layer's center, `x` and `y` position it, and
opacity scales alpha. Transitions weight the fitted layers before they
composite over lower tracks and clip to the canvas. The audio renderer maps and retimes each source, applies its
`effects` array in order, then applies the clip envelope and clip/track
gain before mixing and limiting the result. The effect types are
`eq`, `compressor`, `limiter`, `de-esser`, `noise-reduction`, `reverb` and `delay`. See [effect controls, routing and analysis](#effect-chains). See the [CLI reference](PRODUCT.md#opencut-cli) for export controls.

Clips on the same track can touch at exclusive boundaries. A declared
canvas duration must cover all clips and subtitles. The current renderer
takes up to 128 clips and 1,200 seconds (20 minutes), a frame rate of 1–120 fps, and
even dimensions up to 3840 pixels per side and 3840×2160 pixels total.
Full-program [professional audio mastering](#professional-dialogue-mix) still has a
600-second limit. Ordinary timeline audio can run for the full 20 minutes.
Transparent canvas areas are flattened over black in MP4 and PNG previews.
Dense overlapping stacks composite in ordered lossless passes when needed.
These passes use temporary disk space even when picture caching is disabled.

Asset and timeline IDs use letters, digits, underscores and hyphens and
start with a letter or digit. Explicit project, asset, track, clip, cue,
marker and transition IDs must be unique across those entities. Generated
track IDs derive from track content, with a suffix for identical tracks.
Generated clip IDs derive from their track and exact timeline start. Use
explicit IDs for references that should survive edits. Defaults are
deterministic, including the project timestamps, which default to the
Unix epoch. Identical definitions and sources on the same toolchain build
the same composition. A trusted TypeScript script can supply different
inputs on different builds.

### Media preprocessing recipes

An asset can declare a `recipe` of 1–32 ordered steps. Set `kind` to the
final media kind. Multiple declarations can use the same source with different
recipes. The [example](../examples/video/recipes.sequence.ts) shares a trim between a
cropped video and a normalized soundtrack.

| `type`              | Parameters and behavior                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trim`              | `start`, `end` in seconds from the current input’s container start. End is exclusive. Cuts each retained stream at the same boundaries and rebases the range. Video cuts align to available frames. |
| `crop`              | Integer `x`, `y`, `width`, `height` within the current oriented image. Cropping before resizing uses the original pixel grid.                                                                       |
| `resize`            | Integer `width`, `height` in square pixels. Optional `method` is `bicubic` (default), `bilinear`, `lanczos`, or `nearest`.                                                                          |
| `frameRate`         | `numerator` and optional `denominator` (default 1), 1–120 fps. Uses FFmpeg’s nearest timestamp drop/duplicate conversion. Fractional frame boundaries can round by a frame.                         |
| `interpolateFrames` | Synthesizes frames at the requested cadence, preserving picture duration and the selected audio stream. See [AI interpolation](#ai-interpolation).                                                  |
| `smoothSlowMotion`  | Synthesizes frames while extending picture duration by `1 / speed`. Drops the selected audio stream. See [AI interpolation](#ai-interpolation).                                                     |
| `extractAudio`      | Selects the input’s default audio stream and outputs audio. Pads a delayed audio start with silence to retain its position.                                                                         |
| `normalizeAudio`    | One-pass loudness normalization. Optional `targetLufs` defaults to −16 and accepts −40 through −10. Requires audio.                                                                                 |
| `superResolution`   | Set even `width` and `height` in the source aspect ratio. Optional `quality` overrides the render profile.                                                                                          |
| `denoise`           | Apple VideoToolbox temporal noise filtering. Set `strength` to `light`, `medium` (default), or `strong`, independently of render quality.                                                           |
| `convert`           | `format` is `mov` (FFV1 with PCM) or `mp4` (H.264 with AAC and even dimensions) for video, `png` for images, and `wav` (float PCM) or `flac` for audio.                                             |

Steps select the same primary video and audio streams as composition. By
default, each step writes lossless MOV, PNG, or WAV for the resulting kind.
A conversion applies to that step. Put it last when you want that format
as the asset consumed by the renderer. Use either `recipe` or `freezeFrame`
on an asset.

Recipe inputs are single local media files. Supported formats include MOV/MP4,
MKV/WebM, AVI, AAC, AIFF, FLAC, MP3, Ogg, WAV, BMP, TIFF, JPEG, PNG, WebP,
GIF, and APNG. A video trim must intersect the picture stream. The result
includes audio when the selected audio stream overlaps the range. For a
source whose picture starts at 0.2 s and audio starts at 0 s, a trim from
0.8 s to 1 s selects the picture at those container timestamps. If the audio
ends before 0.8 s, the result contains picture only.

A video trim with `clock: 'picture'` measures `start` and `end` from the
picture stream's start. It keeps the frame covering the in-point, rebases
that frame to zero, and preserves later picture and audio timing relative
to the requested cut. The end remains exclusive.

Clip source positions refer to the final processed media. For example, a
trim from 8 to 10 seconds makes the selected picture available from source
position zero on the derived asset. Composition uses the probed duration and
stream offsets of the derived media.
Use an asset recipe to share a baked crop across clips. Use
`visual.sourceWindow` for source-pixel framing on a single placement and
`visual.crop` for fractional masking of its fitted layer.

Use `opencut recipes inspect DEFINITION --json` for the ordered steps and
estimated metadata, or `opencut recipes validate DEFINITION` to check the
recipe declarations and input streams. These commands probe sources without
transcoding. `opencut validate`, `inspect`, `preview`, and `render` compile
and materialize referenced recipes as needed. See [CLI flags and limits](PRODUCT.md#media-recipes).

#### AI interpolation

Use this asset recipe for 24 → 48 fps.

```ts
import type { VideoRecipe } from '@opencut/sdk';

const recipe: VideoRecipe = [{ type: 'interpolateFrames', numerator: 48 }];
```

Use this recipe for half-speed picture at 30 fps.

```ts
import type { VideoRecipe } from '@opencut/sdk';

const recipe: VideoRecipe = [
  { type: 'trim', start: 2, end: 6 },
  {
    type: 'smoothSlowMotion',
    numerator: 30,
    speed: 0.5,
    quality: 'quality',
    sceneCuts: [1.2],
  },
];
```

- `numerator` and `denominator` set the target rate from 1 through 120 fps.
  The denominator defaults to 1. `speed` for slow motion ranges from 0.125
  inclusive to 1 exclusive. At output picture time `t`, slow motion samples
  input picture time `t * speed`. It writes silent video starting at zero.
  Duration-preserving interpolation starts the derived container at the
  first retained stream and preserves the relative picture and audio offsets.
  If an earlier track is discarded and the retained picture and audio started
  at 0.125 s and 0.25 s, the derived picture starts at zero and audio at
  0.125 s. The recipe encodes the selected audio as float PCM and trims decoder
  padding beyond a declared audio endpoint.
- An authored `quality` of `fast`, `quality`, or `maximum` takes precedence over
  the command's profile. Omit it to use `fast` in previews and `quality` in
  final renders by default. `fast` uses the low-latency midpoint model and
  supports a source-clock rate (`target fps / speed`) up to 2× input cadence.
  `quality` and `maximum` use the same quality-priority offline VideoToolbox
  Frame Rate Conversion revision 1 with on-the-fly optical flow. They compute
  the requested phase within each input pair. Every profile requires a
  source-clock rate above the input cadence.
- The sampler follows decoded presentation timestamps, including variable
  cadence. At source timestamps the sampler emits the source frame. The
  offline backend round-trips 8-bit YUV through RGBA for its FP16 surfaces.
  Fast can reuse the midpoint on long VFR intervals. If the duration ends
  between grid points, the final packet is shortened to keep the endpoint.
  Subsequent recipe steps use the declared cadence even when the shorter
  packet changes the average frame rate reported by a probe. For example,
  a 48 fps interpolation result can feed a 50 fps step in the same recipe.
- `sceneThreshold` is the FFmpeg scene change score from above 0 through 100
  and defaults to 8. `sceneCuts` are strictly increasing seconds relative to
  the first picture frame in this step's input. A cut between frames applies
  to the first decoded frame at or after that time. The sampler holds the
  previous image until a detected or explicit cut and holds the final source
  image through its last interval. Automatic detection is heuristic. Specify
  known edits in `sceneCuts`, especially where two shots have similar colors.
- Put a `trim` before the AI step to limit processing to that input range.
  Source positions on timeline clips use the final derived asset's clock.
  A high-rate derived asset needs a matching canvas frame rate when the
  delivered composition should show every synthesized frame.

Fresh AI steps require an Apple Silicon Mac, OpenCut built with the macOS
26+ SDK, and FFmpeg with `scdet` and `libx264`. Offline interpolation requires
macOS 15.4 or later. Low-latency interpolation requires macOS 26 or later.
OpenCut opens a VideoToolbox model session for the actual oriented dimensions
and quality. Inputs must be even-sized, progressive, 8-bit, video-range SDR
4:2:0 with right-angle rotation if a display matrix is present. Untagged range
is interpreted as video range. When audio is present, the picture stream must
declare its duration. The derived MOV uses lossless H.264, retains the source
color tags where specified, and keeps portrait geometry. Full-range, HDR,
higher-bit-depth, and unsupported configurations fail with an error. Use
`opencut system inspect --json` for hardware diagnostics. AI steps have no
automatic fallback. The separate `frameRate` recipe is available for regular
timestamp-based conversion.

Fine edges and partly occluded motion can soften or warp between frames.
In the reviewed [Tears of Steel](https://mango.blender.org/about/) excerpts,
fast foreground machinery sometimes blurred more on synthesized frames.
Faster movement, flashes, and subtle cuts can also challenge scene detection.
Review synthesized frames and cut boundaries in the final composition. See
the [CLI processing limits and cache behavior](PRODUCT.md#media-recipes).

#### AI enhancement

For numbered PNG or JPEG stills, use [`opencut process frames`](PRODUCT.md#upscale-an-image-sequence)
to produce a 2× PNG sequence before compositing. Each frame can be rebuilt independently.

For timed video, add `superResolution` to the source asset’s `recipe`. Set the size you want
from that step. OpenCut calculates how many pixels SwiftVR should process.
Changing the export dimensions alone scales the finished composition.

Start with a short section that includes motion and fine detail. This
example processes seconds 2 through 6 of a 720p or 1080p 16:9 source.

```ts
import type { VideoRecipe } from '@opencut/sdk';

const recipe: VideoRecipe = [
  { type: 'trim', start: 2, end: 6 },
  {
    type: 'superResolution',
    quality: 'quality',
    width: 3840,
    height: 2160,
  },
];
```

Set 2160 × 3840 for a 9:16 portrait input. Both dimensions must be even and
match the source aspect ratio. To deliver UHD, set the composition canvas
to the matching dimensions as well.

Both `superResolution` and `denoise` set time zero to the earliest retained video or
audio stream and preserve the delay between them. A `trim` before enhancement
uses the source container's clock. A `trim` after enhancement uses the derived
file's clock. For example, if an unselected track starts at 0 s, the selected
video at 2 s, and the selected audio at 2.25 s, the derived video starts at 0 s
and the audio at 0.25 s. Timeline clip offsets use the final recipe output.

OpenCut runs the steps in recipe order. Denoising before upscaling keeps
denoising at the smaller dimensions. For 30 → 60 fps, upscaling first
enhances half as many frames, but interpolation then has to support and
process the larger frames. Interpolating first keeps interpolation at the
original dimensions and doubles the number of frames sent to enhancement.

##### Choose a processor

| Recipe setting                             | Processor                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| Omit `backend`, use `quality` or `maximum` | [SwiftVR](../README.md#swiftvr) when available, otherwise VideoToolbox temporal 4× |
| Omit `backend`, use `fast`                 | VideoToolbox low-latency 1.5× or 2×                                                |
| `backend: 'swiftvr'`                       | Require local SwiftVR for every profile. Missing dependencies stop processing.     |
| `backend: 'videotoolbox'`                  | Use the Apple model for the selected profile.                                      |

The example fixes `quality: 'quality'` so previews and exports select the
same processor on this machine. Omit `quality` to inherit the command’s
profile. Preview defaults to `fast` and render defaults to `quality`.
Use an explicit backend when sharing a definition that must use a specific
model. [Packaging](PRODUCT.md#portable-projects) records the chosen backend.

##### SwiftVR processing size

SwiftVR restores the frames at the size it receives. For small inputs,
OpenCut uses bilinear scaling. It stops at the requested size, 2× per
side, 1,048,576 pixels or 1920 pixels on the long edge, whichever comes first.
It rounds each side down to an even number. Sources already above the
pixel target stay at their original size. Lanczos handles any remaining
enlargement to the requested dimensions, up to 4× per side.

| Source      | SwiftVR processes | Recipe output |
| ----------- | ----------------- | ------------- |
| 320 × 320   | 640 × 640         | 1280 × 1280   |
| 640 × 360   | 960 × 540         | 960 × 540     |
| 750 × 1000  | 886 × 1182        | 1500 × 2000   |
| 1920 × 1080 | 1920 × 1080       | 3840 × 2160   |

Check the plan before running the model.

```sh
opencut recipes inspect edit.sequence.ts --quality quality --json
```

Find the `superResolution` step in `recipes[].steps[]`. Its
`parameters.backend` identifies the processor. For SwiftVR, `inferenceSize`
is the size sent to the model and `media.width` and `media.height` are the
output dimensions. SwiftVR internally pads each side to a multiple of 32.
The padded area must fit within 1920 × 1088 pixels and neither side may
exceed 1920. Crop or resize larger inputs first. The worker resets at scene
cuts and discards the padding it adds to incomplete frame groups.

##### VideoToolbox settings

The fast model selects 1.5× if it covers the target and gives even dimensions,
otherwise 2×. The largest fast output is 2×. The quality and maximum profiles
use the temporal 4× model (revision 1) on inputs up to 1920 × 1080 or
1080 × 1920. Portrait frames rotate for processing and rotate back.
The model uses the previous input and output and resets at detected cuts.

`denoise` always uses the VideoToolbox temporal noise filter and preserves
dimensions. The strengths `light`, `medium` and `strong` correspond to 0.25,
0.5 and 0.75. An isolated frame has no neighboring frames in its shot for
the filter to use. A range with no eligible references fails. Apple exposes
no separate deblocking control here.

These VideoToolbox operations require Apple Silicon, macOS 26 or later
and a build made with the macOS 26+ SDK. In `opencut system inspect --json`,
check `low-latency-super-resolution`, `video-super-resolution` or
`temporal-noise-filter`. For offline portrait upscaling, check the transposed
dimensions. macOS manages the Apple models.

##### Input requirements and export checks

Inputs need a constant frame cadence from 1 through 120 fps, square pixels,
progressive 8-bit video-range SDR 4:2:0, and even dimensions. With audio,
the source must declare its picture duration. Use `frameRate` before AI
enhancement for variable-rate sources. The derived lossless MOV retains
picture cadence, a partial final packet, relative audio timing, and
supported primaries, transfer, matrix, and video range. When the matrix
tag is missing, OpenCut resolves the matrix from the input dimensions and
codec before enhancement and writes it to the derived file. Untagged range is
interpreted as video range. HDR, full-range, higher-bit-depth, alpha, and
unsupported model configurations produce errors. The preview and final MP4
use the timeline renderer's BT.709 output space.

Final exports compare local texture with a Lanczos resize on up to three
frames per shot. When the check flags a shot, VideoToolbox exports use
Lanczos for that whole shot. SwiftVR exports keep the generated frames and
warn about the affected asset, recipe step and shot count. Preview and
export use separate cache entries.

For a visual check, replace `superResolution` in a comparison definition
with `resize` using `method: 'lanczos'` at the same dimensions. Compare
several consecutive frames. Watch for changes to facial features, hair,
lettering and moving edges. SwiftVR can generate plausible detail that
was absent from the source.

### Layout assertions

Use `layoutAssertions` to record placement requirements in project pixels.
Give each assertion a unique `id` and select a clip or subtitle cue by ID
with `target: { clip: 'id' }`, a visual track with `target: { track: 'id' }`,
or all burned-in subtitle cues with `target: { subtitles: true }`.

```ts
layoutAssertions: [
  {
    id: 'dialogue-anchor',
    kind: 'bottom-center',
    target: { subtitles: true },
    bottom: 120,
    tolerance: 2,
  },
  {
    id: 'dialogue-ink',
    kind: 'glyphs-centered',
    target: { subtitles: true },
    tolerance: 6,
  },
  {
    id: 'watermark-anchor',
    kind: 'upper-left',
    target: { clip: 'watermark' },
    top: 28,
    left: 28,
    tolerance: 2,
  },
  {
    id: 'portrait-panel',
    kind: 'centered',
    target: { clip: 'portrait' },
    against: 'photo-panel',
    tolerance: 2,
  },
  {
    id: 'photo-cover',
    kind: 'covers-canvas',
    target: { clip: 'hero-shot' },
  },
],
```

`centered` compares horizontal and vertical centers. `inside` checks
containment, with optional `insets: { top, right, bottom, left }`. Both use
the canvas by default and accept `against` for a named element.
`bottom-center` compares the center X and bottom edge to the canvas anchor.
`upper-left` compares the left and top edges to the requested offsets.

Text placement uses the background panel when present and native font ink
metrics otherwise. `glyphs-centered` compares shaped glyph bounds in both
axes against a background panel and excludes stroke, shadow and active-word
highlight effects. `covers-canvas` checks all four canvas corners against
the fitted media polygon, including crop, rotation and animated placement.
Media and graphic checks use the fitted layer's geometry. Transparent
pixels inside source artwork and face placement need visual review.
Groups with a matte or foreground blur require visual review and produce a
structured unsupported-geometry result.

`tolerance` defaults to zero and `required` defaults to true. OpenCut
checks the active project frame range and returns the worst frame per
resolved segment. It skips frames where a transition fully hides a layer.
If authored motion takes a shot off-canvas during a visible part of a fade,
its coverage check still fails. An assertion targeting missing geometry
fails. This includes targeting subtitles in a render made with `--no-subtitles`.
Set `required: false` to collect an advisory result. See the
[CLI report fields and exit behavior](PRODUCT.md#layout-assertions).

### Inspect, preview and render

With the checkout fixtures generated, open [the review example](../examples/video/review.sequence.ts) to try a two-second
composition with video, an image overlay, subtitles, a dissolve and an audio
track. Edit its imported `review-title.ts` to update the title and project name.

```sh
opencut preview examples/video/review.sequence.ts --watch
opencut timeline inspect examples/video/review.sequence.ts --timestamp 1
opencut preview frame examples/video/review.sequence.ts --timestamp 1 --output frame.png
opencut preview contact-sheet examples/video/review.sequence.ts --from 12 --to 36 --count 4 --output review.png
opencut preview clip examples/video/review.sequence.ts --from 6 --to 42 --quality maximum --output review.mp4
```

A timestamp can be decimal
seconds, a fraction such as `1001/30000`, or a clock time such as `00:00:01.500`.
It selects the project frame covering that time. `--frame` selects a frame
directly. Range ends are exclusive and clips have a 30-second limit.
Use [frame-targeted contact sheets](PRODUCT.md#frame-targeted-contact-sheets)
to review the rendered frames around a cut or caption boundary.

Watch mode defaults to the `fast` profile. Use `--quality quality`
to preview recipes that require offline AI processing.

For browser playback, add `--ui` to the watch command. OpenCut prepares
the entire timeline in the background and keeps compatible sections across
saves. Play becomes available after the opening section renders. Add
`--review` to wait for the complete video before enabling Play. With
`--ui --json`, the CLI prints a player URL and a
[session status URL](PRODUCT.md#session-status).

Without `--ui`, watch prints the build stages and the path of each playable MP4. Use
`--size` to change the default 640-pixel cap on the longest side. Open the
printed path in a video player. Open the new path when a rebuild produces
a new MP4. A build error leaves the last valid preview available.

With `--watch --json` alone, stdout carries one event per line. Each event has a `status`
(`compiling`, `rendering`, `ready`, or `error`), an attempted `generation`, and
a `current` field. `current` is `null` until the first playable preview and
then contains its `generation`, `sourceRevision`, `path`, `frameCount`, and
`quality`.
An `error` event also includes an `error` message and watch keeps running.

A `ready` event can reuse the current MP4 when an edit leaves the render plan
unchanged. The MP4 is temporary. Copy it while it is current to keep it, or
use a one-shot preview command to write a named output. Press Ctrl-C to stop
watching and remove the temporary preview files.

Watch mode debounces saves and tracks the entry, local ESM imports,
including Node `#` aliases that resolve to local files, referenced font
files, and local media. It reuses unchanged media snapshots and probe
results. Changes to the render plan encode a full preview
playback movie with the shared renderer. Larger compositions take longer to
refresh. Media may need temporary disk space for copies when the filesystem
cannot clone them.
Only open trusted TypeScript. Bare package files, arbitrary files read by
script code, and external state are outside the tracked inputs.

`validate` checks the schema, timeline, media kinds, source bounds and
full-render constraints. Its JSON output includes `{ ok, path, frameCount }`.
The frame count is available for both declared and inferred durations.
`inspect --json` returns the compiled snapshot and its exact rational duration.
Both commands use ffprobe for declared media and can run without
media tools for asset-free definitions.

Full renders support up to 512 distinct subtitle cues that appear on the
output frame grid. `validate` and `inspect` check this limit before
any render. `preview frame --frame N --output FRAME.png` counts only the cues
visible in the selected frame, so a long subtitle track can still be reviewed
one frame at a time. `render --json` prints one result on stdout after verified
publication. TypeScript console messages go to stderr.

Each compilation captures a frozen project snapshot, its render plan and its
source metadata. Edits to the definition after compilation apply on the next
invocation. Validation and rendering do not save a project or add editing
history. Render and preview commands publish a new output only after
verification. Send SIGINT (Ctrl-C) or SIGTERM to request cancellation.
Watch can cancel the worker that evaluates TypeScript. If TypeScript evaluation
stalls in a one-shot CLI command, send a second signal to terminate the CLI.

SDK callers can pass `await compileVideo(file, { signal, preview: true })`
to `previewVideo` for project inspection, exact frame inspection, PNGs,
contact sheets and clips. `watchVideo(file, { onStatus, signal })` delivers
playable revisions and build errors. The SDK reference documents the lifetime
of these revisions. [SDK reference](ARCHITECTURE.md#typescript-sdk)

### Reusable functions and parameters

Use TypeScript functions and imports to compose the same definition fields.
A helper can return one clip, a group of clips with transitions, subtitle
cues, or an audio clip with effects. Give each placement a distinct,
stable scope. When one piece references another, qualify their IDs with
`videoId(scope, localId)`. Reuse the same qualified clip IDs in transitions.
For a whole group of tracks, [placeSequence](ARCHITECTURE.md#place-a-reusable-sequence)
can qualify IDs, rewrite references and shift timeline positions together.
The compiler also supplies stable IDs for clips and tracks when explicit IDs
are unnecessary.

Use `defineVideo(shape, compose)` to declare external inputs and infer their
types inside the composition function. `videoParams` exposes Zod builders.
OpenCut treats an omitted parameter file as an empty object and reports
missing required fields, unknown top-level keys, and invalid values with
`params` paths. Use `z.strictObject` for nested records that should also
reject unknown keys. Defaults and transforms resolve before composition.
Keep resolved values JSON-compatible. The composition function can be
asynchronous and runs once per compile. Batch compiles each variant in its
own worker with fresh module state.

The [three-second example](../examples/video/short-batch.sequence.ts) imports
[sequence, title, subtitle, and soundtrack helpers](../examples/video/batch-sequences.ts).
It places the same two-clip sequence with a dissolve in the intro and outro
using separate scopes. Its [manifest](../examples/video/short-batch.variants.json)
selects landscape, portrait, and square canvases with different titles and
captions. The square variant selects alternate footage and audio.

```sh
opencut validate examples/video/short-batch.sequence.ts --params examples/video/short-batch.params.json
opencut preview frame examples/video/short-batch.sequence.ts --params examples/video/short-batch.params.json --frame 12 -o review.png
opencut batch examples/video/short-batch.sequence.ts --variants examples/video/short-batch.variants.json --output-dir ./outputs --concurrency 2
```

One-shot inspection, frame and clip previews, contact sheets, and subtitle
export accept the same `--params` file as `render`. For a quick comparison,
generate a contact sheet for each parameter file you want to review.

```sh
opencut preview contact-sheet examples/video/short-batch.sequence.ts \
  --params examples/video/short-batch.params.json --count 4 -o contact.png
```

In the SDK, pass `params` to `compileVideo` and review the resulting
composition with `previewVideo(compiled)`.

### Moving a definition to another machine

Package one resolved parameter selection with
[`opencut package`](PRODUCT.md#portable-projects). Keep the package together
when moving it. The editable files retain their original relative layout
under `project/`. Render the generated `opencut.bundle.sequence.ts` at the
package root. Projects with external frame renderers require a local
interpreter and cannot be packaged.
A named font file travels with the bundle. The receiving machine supplies
OpenCut, FFmpeg and any system AI backends required by the recipes.

### Routing dialogue tracks

`professionalMix` enables dialogue cleanup, editable gain automation, music ducking and output loudness management. Set `audioRole` on audio or video tracks to route them as `dialogue`, `music` or `other`. See [settings and examples](#professional-dialogue-mix).

Set `channelMode: 'mono-center'` on an audio or video track to
[center its dialogue in a stereo mix](#centered-mono-dialogue).
Use `musicComparison` to choose among
[independently edited music tracks](#compare-music-candidates).

### Visual track groups

`visualGroups` isolates a contiguous set of visual tracks, identified by
explicit track IDs in bottom-to-top order. Each track belongs to at most
one group. A group can assign a separate member track as its alpha
`matte`. That track defines visibility of the group's other tracks.
An empty matte is transparent. Supply a group `clip` rectangle in logical
pixels. The group can apply `blur`, then static `scale` and `rotation`
about the canvas center, `x` and `y` offsets, and `opacity` once after
the children combine. Group and effect output is clipped at the project
canvas. `backdropBlur` blurs the actual lower-track picture within the
transformed group alpha. Blend a group with that backdrop using
`normal`, `multiply`, `screen` or `overlay`. The compositor uses
straight-alpha SDR surfaces and premultiplies for spatial blur.
Both `blur` and `backdropBlur` accept 0–1024 logical pixels.
Audio routing follows the original tracks.

An existing `cross-dissolve` can specify a `style` using
`{ kind: 'dip-to-color', color: '#102030' }`,
`{ kind: 'wipe' | 'slide' | 'push', direction: 'left' | 'right' | 'up' | 'down' }`,
`{ kind: 'zoom', amount: 0.18 }` or `{ kind: 'blur', radius: 18 }`.
The same centered, frame-aligned transition window applies between adjacent
pictures on one track. First and last transition frames match their
corresponding endpoints. Timed graphics and video require source handles.
Images and static SVGs hold their source frame throughout the transition,
including before the incoming clip's nominal start. The nominal cut still
controls audio. Directional styles progress linearly by default and accept an optional
`easing: { type: 'cubic-bezier', x1, y1, x2, y2 }` with all four controls
between 0 and 1.

Native subtitle styling accepts `activeWordStyle: { color, background? }`
for timed emphasis. Omitting it preserves existing word-highlight colors.

### Beauty recipes

The `beauty` recipe binds source-time effects to a specific analysis, shot,
and person track. It must come first when enabled. See
[beauty effect parameters, time mapping and protection policies](#beauty-and-body-reshaping).

## Named timing across frame clocks

The [vertical definition](../examples/video/vertical.sequence.ts) places clips and
markers with two frame clocks. The [SDK example](ARCHITECTURE.md#named-timeline-events)
shows how to reference a clip boundary with `timingRef` and use `span` for
a caption. In the vertical example, `scene.start(15)` places the landing
15 author frames after the scene starts. At 30 fps that is half a second.
The hit uses `landing.marker(-2)` on the 60 fps delivery clock, so it
leads the landing by two delivery frames. Changing the dialogue duration
moves all three events together. Inspect the base revision with
`opencut timeline inspect examples/video/vertical.sequence.ts --metadata-only --frame 88 --json`.
The [resolver](https://github.com/dante-teo/opencut/blob/main/packages/core/src/named-timing.ts) defines the constraints.
[Revision tests](https://github.com/dante-teo/opencut/blob/main/tests/integration/semantic-authoring.test.ts) exercise them.

## Direct a shot

**Default animation direction**

The animation should feel like a beautifully crafted, interactive digital toy coming to life. Bright, friendly, tactile, and full of magical little surprises. Every movement should feel intentional, every interaction satisfying, and every transition effortless. Combine premium UI motion design, playful spring physics, expressive micro-interactions, dynamic infographics, and layered animation into a seamless visual storytelling experience. Keep the animation density consistently high, while maintaining exceptional clarity and comfortable readability.

### Make the toy feel alive

- Build a chain of causes. A button sinks, its shadow closes, a meter wakes, a seed grows and the flower blinks. Show what each action changed. Script the interaction on the timeline so the video works without input.
- Keep activity flowing by handing attention from one movement to the next. Let the next response start as the previous one settles. During a reading hold, keep text steady and let a small highlight travel, a leaf sway or a character react at the edge.
- Give objects weight. Compress briefly on contact, overshoot once and settle. Keep light direction consistent as the object turns. Separate foreground and background with parallax, contact shadows and occlusion. Drive the number and chart from the same clamped value. Let the housing spring while the measurement stays accurate.
- Plan one delightful surprise earned by the story. Invent a different object, material and response for each brief. Match the audience and respect explicit brand, accessibility and tone constraints.

See [Bloom](../examples/motion/studies/Garden.tsx) for a complete five-second example.

Before coding, finish “The viewer sees ___ become ___ and understands ___.” Choose a detail from the material to motivate that movement.

### Make three decisions

1. **Design the landing first.** At the smallest viewing size, make a still with one obvious subject, one supporting detail and space for the eye to rest. Check the actual copy, faces, background contrast, safe margins and caption area. Give the brightest color or strongest contrast to the part that changes meaning.
2. **Pick a visual idea.** Consider two different verbs, such as gather versus unfold. Pick the one that explains the change. Carry a recognizable shape, direction or color through the cut. If the last title bounced into place, let this one emerge from the action or start already visible. A new palette alone gives the same choreography.
3. **Write a short beat map.** Mark what starts the action, where attention moves, when the answer lands and how long it stays readable. Work back from the word, musical accent or cut. Start a heavy movement early so its impact lands on the beat. Use a quick attack and slower settle for a light tap. Let a secondary response trail the lead. Keep the next subject still until the eye reaches it.

For a 48-frame reveal at 24 fps, try frames 0–5 for a small pullback, 6–18 for the change, 19–25 for one response and 26–47 to read. Adjust to the words and the edit. If a long line needs longer, reveal it earlier or give it another shot.

### Choose one starting point

- **Voice.** Echo one stressed word with `typeWave`. Keep connected scripts intact. For timed highlights, use scene kinetic text.
- **Organization.** Match identities with `reflow`. Paint the lead last and bend other paths away from it.
- **Impact.** Pair `pulse` and a short `burst`. Aim the spray along the gesture.
- **Transformation.** Draw an SVG path and morph matching points with Anime.js. Check winding and starting points if the midpoint twists.
- **Scale.** Pull back from a detail to reveal its context. For real depth, import a camera move rendered in ASD3D.
- **Sound.** Map bounded RMS to one property or trigger an accent on a declared beat. Check silence, peaks and mask edges.

For sampled poses and editable examples run `opencut skills show --reference references/recipes.md`. For Anime.js, scenes or audio, use `references/graphics.md` with the same command and read the relevant heading. Reuse the mechanism and draw artwork specific to this story.

### Review the motion

Preview the setup, maximum overlap, landing and last visible frame with `opencut preview frame edit.sequence.ts --frame 18 -o crossing.png`. Render a short test and watch at delivery speed across the cut, with sound if present. Stills miss awkward pauses. If you only sampled frames, report that limit.

- Show the goal before the reward. A locked badge makes three arriving stars meaningful. Reserve space for the outcome so a counter need not move just as the viewer starts reading it.
- If everything arrives together, start with the subject and delay one supporting action. If the response steals focus, reduce its travel or contrast before adding effects.
- If the shot feels sluggish, move the impact earlier and keep the reading time. If it feels frantic, remove a competing movement and compare again.
- If the eye loses the subject, keep its position or color continuous, change draw order or reverse the arc. When one shape becomes text, clear the old strokes from each letter’s path before it rises. Inspect the first and last letters separately. A busy reveal can hide a late rush to fit the last word.
- Test the longest copy and the real crop. Seek backward across the transition and compare a repeated frame. Revisit the shot in context after each meaningful change.

## Sample a movement

![Simple treatment on the left and recipe treatment on the right](../examples/motion/studies/pair.gif)

[Editable shots](../examples/motion/studies/studies.tsx) · [Artwork](../examples/motion/studies/Art.tsx) · [Definition](../examples/motion/studies/studies.sequence.ts)

[Render the examples](#render-the-readme-animations) or use the component below in a [React graphic](#author-a-component). Set the asset path to the component file and give it at least 33 frames to reach frame 32. This example uses `useGraphicRandom()`, so add `animation: { version: 1, seed: 8042 }` to the asset. The seed and emitter ID keep the sparks in the same places when you seek back.

### Time a single impact

The circle grows until frame 6. The sparks start there and fade by frame 32. The recipes return values for the requested frame, so you can jump straight to the impact without running earlier frames.

Use `const t = useGraphicFrame()` for the source frame number or `const { frame } = useGraphicTiming()` for the frame from the timing object. Destructuring the number can leave an animation frozen even when export succeeds. Compare two frames where you expect visible movement.

```tsx
import { useGraphicFrame, useGraphicRandom } from '@opencut/graphics/react';
import { burst, pulse } from '@opencut/graphics/recipes';

export default function Impact() {
  const t = useGraphicFrame();
  const random = useGraphicRandom();
  const sparks = burst(t, 24, {
    id: 'contact',
    random,
    start: 6,
    end: 32,
    radius: 110,
    origin: -150,
    sweep: 120,
    gravity: 24,
  });
  return (
    <svg viewBox="0 0 640 360" width="100%" height="100%" fill="#ff704a">
      <g transform="translate(320 180)">
        {sparks.map(({ i, transform, opacity }) => (
          <rect
            key={i}
            transform={transform}
            opacity={opacity}
            width="14"
            height="3"
          />
        ))}
        <circle r={18 + 6 * pulse(t, 0, 6, 19)} />
      </g>
    </svg>
  );
}
```

### Bloom

![Bloom from button press to flower](../examples/motion/studies/bloom.gif)

[Definition](../examples/motion/studies/garden.sequence.ts) · [Source](../examples/motion/studies/Garden.tsx)

`spring(t, 13, 47)` gives a playful overshoot and lands exactly at 1. Pass `'snappy'` as the fourth argument for a tighter response. Apply it to displacement or scale. Use clamped progress for alpha and measured values.

### Kinetic studies

Each shot lasts 48 frames. [Art.tsx](../examples/motion/studies/Art.tsx) selects the shot with `Math.floor(frame / 48)` and resets its local clock with `t = frame % 48`. For example, frame 70 samples the cards at local frame 22.

- **Voice, frames 0–47.** `typeWave(t, 4, { start: 0, end: 26, rise: 62, twist: -24 })` returns one local SVG transform and opacity per unit. Place each inside its own translated group. Sample at `t - 3` behind the original with low opacity for an echo. Leave room for that delay. Try a negative rise for a falling curtain, or `reverse: true` to lead from the other end. Pass shaped words or lines when individual letters would break the writing system.
- **Index, frames 48–95.** `reflow(t, 9, { start: 4, end: 32, from, to, order: 'center', arc: -0.14 })` takes two functions of index returning `{x, y, angle?, scale?}`. Keep index tied to identity even when sorting for paint. A signed arc of 0.25 bends a quarter of the travel distance perpendicular to the route. Set it to zero for straight travel. Use one pose on a parent group for a pan and zoom. Rotate and scale around local zero.
- **Seed burst, frames 96–143.** `burst` distributes marks across a sweep in degrees clockwise from the positive x axis. Gravity is the downward displacement at the end. Supply a distinct stable ID per emitter. Change the marks to match the subject, such as flecks of ink or short stitches.

### Timing and limits

`cueProgress(t, { start, end, easing: 'ease-in-out' })` clamps to 0–1. Choose linear, ease-in, ease-out or ease-in-out. `pulse(t, start, peak, end)` returns to zero. Times increase strictly. Use one unit consistently. The array recipes accept 1–256 items and `spread` from 0 up to but excluding 1. Larger spread delays later starts while preserving the end. The limit applies per call. Keep layers and repeat counts small.

To extend the set, add a pure function of time, stable inputs and bounded count. Include an editable shot, a preview and tests for the beginning, a crossing, the end and shuffled sampling. Keep styling out of the timing function.

## Graphics

Use `kind: 'graphic'` for SVG, React, [TypeScript frame providers](#typescript-frame-providers)
or [external scripts such as Python](#external-frame-renderers).
A graphic is a surface with optional transparency on an ordinary video
track. Place it above or below any other visual track and use the existing
fit, crop, position, scale, rotation, opacity, and outer keyframes.

For 3D shots, render in ASD3D and import the result. See [Migrate 3D
projects](#migrate-3d-projects) for existing definitions and portable bundles.

### Install the optional React browser

React graphics require the pinned Chromium Headless Shell. Install it under
the account that runs OpenCut.

```sh
"$(brew --prefix node@24)/bin/node" \
  "$(brew --prefix opencut)/libexec/node_modules/playwright-core/cli.js" \
  install --only-shell chromium
opencut doctor --json
```

From a checkout, use `pnpm --filter @opencut/graphics exec playwright-core
install --only-shell chromium` after installing the workspace dependencies.
The `graphics.path` and `graphics.status` fields in `opencut doctor --json`
identify the shell executable and whether OpenCut can access it. If you see
`missing-browser` with a full Chromium build installed, run the shell install
command above. A preview frame also checks that the shell can start with its
platform sandbox. Static SVG and ordinary media render without a browser.

### Author a component

Save this component as `graphics/Headline.tsx`.

```tsx
import { graphicProgress, useGraphicTiming } from '@opencut/graphics/react';

export default function Headline({ title = '项目进度 / Project progress' }) {
  const { frame, durationFrames, height } = useGraphicTiming();
  const opacity =
    graphicProgress(frame, 0, 12) *
    (1 - graphicProgress(frame, durationFrames - 12, durationFrames - 1));
  return (
    <div
      style={{
        position: 'absolute',
        left: '7%',
        bottom: '8%',
        maxWidth: '80%',
        background: '#102e2ad9',
        padding: '0.6em 0.9em',
        borderRadius: '0.5em',
        fontSize: height * 0.058,
        color: '#fff',
        opacity,
      }}
    >
      {title}
    </div>
  );
}
```

Reference its file path from the definition. Use asset props as defaults and
clip props for a specific placement. The clip replaces matching keys at the
top level, including complete nested objects and arrays.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: { width: 640, height: 360, frameRate: 24 },
  assets: {
    headline: {
      kind: 'graphic',
      renderer: 'react',
      path: './graphics/Headline.tsx',
      durationFrames: 120,
      props: { title: '项目进度 / Project progress' },
    },
  },
  tracks: [
    {
      type: 'video',
      clips: [
        {
          asset: 'headline',
          at: 24,
          sourceIn: 6,
          sourceOut: 120,
          props: { title: '研究结果 / Research results' },
        },
      ],
    },
  ],
});
```

Omit `width` or `height` to use the corresponding project canvas dimension.
The component always lays out at its logical size. The existing preview size
and output resolution controls scale the complete composition.

Animated graphics require `durationFrames` and an exclusive `sourceOut`.
At the placement above, timeline frame 24 samples source frame 6. Trimming
or splitting preserves the source offset and duration. At fractional speeds, integer sampling rounds down to a source frame.
Frame providers also receive the exact source time.
Slow playback can repeat samples and fast playback can skip them. An output
FPS override resamples the finished composition. Outer visual keyframes
remain clip-local. Use opacity keyframes or component animation for graphics
entrances and exits.

For a graphics-heavy cut, try
`opencut preview edit.sequence.ts --watch --ui --size 540 --fps 15`.
When the preview samples evenly spaced project frames, OpenCut can skip
drawing the frames in between. For example, a one-second animation at
60 fps can use frames 0, 4, 8, …, 56 for a 15 fps preview. Clips that start
midway through the preview follow the same sampling grid. Transition blends
and uneven sampling intervals can still require every project frame.
This optimization applies to [Live Preview](PRODUCT.md#playback-quality-and-buffering).
Exporting with `render --fps 15` still resamples the completed composition.

For faster updates during editing, put independently editable scenes in
separate clips and React modules. Changing a shared module can invalidate
every section that uses it. For an animation that settles into a still
image, see [Reuse a settled graphic](#reuse-a-settled-graphic).

### Runtime API and assets

Use `@opencut/graphics/react` and `@opencut/graphics/templates` in components.
For editor type checking, [link the bundled graphics package](../README.md#use-the-bundled-sdk-from-a-node-project).

- `useGraphicFrame()` returns the source frame as an integer.
- `useGraphicTiming()` returns the frame, full source frame count, rational
  `frameRate`, source-local `seconds`, and logical `width` and `height`.
- `graphicProgress(frame, start, end)` returns eased 0–1 progress.
- Declare named files with `resources: { logo: 'media/logo.png', rows:
'graphics/rows.json' }`. Resolve those paths from the definition.
  `useGraphicResource('logo')` returns an image or font data URL.
  `useGraphicData('rows')` decodes declared JSON.
- TSX and JSX can import browser-compatible JS, TS, JSON, CSS, local images,
  SVG image resources, and TTF, OTF, WOFF and WOFF2 fonts. Relative imports and
  CSS URLs resolve from their importing module. Use CSS `@font-face` to pick
  a custom font. OpenCut provides a bundled Simplified Chinese fallback.
- Frame-driven JSX, CSS values, and inline SVG attributes determine the
  picture. Keep the output a pure function of props, resources and
  source-local timing. Use an explicit seed for pseudo-random effects.
  CSS animations and transitions are disabled. Timers, animated media,
  effects that change the picture after capture, and mutable global state
  are outside this contract.

React captures the committed tree and waits for fonts and image decoding.
Components run in an ephemeral offline Chromium context with a restricted
resource origin and no Node bridge. Compile and render graphics
from sources you trust. Errors from a component or its imported modules
include the original TSX or TS filename, line and column when a frame
location is available. Source maps travel with offline bundles.

### Design a motion sequence

Start with [motion direction](#direct-a-shot) for choreography and review, then
[recipes](#sample-a-movement) for sampled typography, layout, particles and accents.
The compiler supplies `@opencut/graphics/recipes` alongside the React hooks.

### Anime.js motion graphics

Use the existing React asset with `animation: { version: 1 }` to opt into
the host-controlled Anime.js 4.5.0 runtime. This surface uses the project
frame rate, whole-frame clip boundaries, a finite source duration, and normal
playback speed. Its first valid source frame is 0 and its last is
`durationFrames - 1`. At project frame `f`, an active clip samples
`sourceIn + f - at`. Trimming narrows that range and splitting preserves the
source frame sequence. Both edits keep the clip's position, scale, rotation,
and opacity keyframe motion over the frames they retain. This includes springs
that overshoot a property limit and settle back into range.

A split must leave every attached transition whole. If a fade-in occupies
frames 0 through 7, split at frame 8 or later inside the clip. Exact subframe
sampling, motion blur, and retiming are unavailable in this mode.

Declare exposed inputs with `animation.parameters: { title: 'string' }`.
Supported types are `string`, `number`, `boolean`, and `json`. Set a default
in asset `props` for each declared key. Clip `props` overrides validate against
the same declaration, and unknown keys fail validation. React receives the
resolved values as component props. Use `animation.seed` for `useGraphicRandom()`,
which returns a 0–1 value keyed by a stable string. Declare local resources
through `resources`. Declared fonts are loaded before animation under the
family `OpenCut Resource <id>`.

```tsx
import { useRef } from 'react';
import { stagger } from 'animejs';
import { useGraphicTimeline } from '@opencut/graphics/anime';

export default function Headline({ title }: { title: string }) {
  const root = useRef<HTMLDivElement>(null);
  useGraphicTimeline(root, (timeline) => {
    timeline.add(
      '.word',
      {
        translateY: [42, 0],
        opacity: [0, 1],
        delay: stagger(110),
        duration: 640,
        ease: 'out(3)',
      },
      0,
    );
  });
  return (
    <div ref={root}>
      {title.split(' ').map((word, i) => (
        <span
          className="word"
          key={i}
          style={{ display: 'inline-block', marginRight: 12 }}
        >
          {word}
        </span>
      ))}
    </div>
  );
}
```

Import animation hooks from `@opencut/graphics/anime`. The compiler supplies
its pinned `animejs`, React, and OpenCut graphics modules. Composition
source and local imports stay within the definition directory. OpenCut bundles
them without running project build configuration or package scripts. The
graphics package contains the Anime.js license, with the full notice also
included in OpenCut distributions and Anime.js project bundles.

Build timelines synchronously after commit and use scoped selectors or
element references. React owns the baseline markup. Let Anime.js own the
properties it animates after mount. The host samples the timeline using
`seek(sourceTimeMs, true)` after the DOM and resources are ready. Every
sample starts from a fresh React tree and timeline baseline inside a
reused browser surface. A build callback can return a cleanup function,
and OpenCut reverts its Anime.js scope when the sample unmounts.
`useGraphicSvgId()` returns a unique fragment ID for SVG masks, clip paths,
filters and gradients.

Use timelines, keyframes, easing and springs, stagger, and `svg` helpers
for stroke drawing, motion paths and compatible SVG morph targets. Supply
explicit from/to values or a stable authored baseline. Author morph shapes
with corresponding commands and points and check intermediate frames.
Build all necessary DOM before the timeline runs. Callback side effects,
playback loops, timers, WAAPI, autonomous CSS transitions and animations,
wall-clock values, user input and network data are outside the deterministic
contract. Use ordinary OpenCut tracks for audio and video.

Use `opencut timeline edit-graphic --help` for the CLI commands to import,
place, and edit motion clips in a new definition.

The [Tideline example](../examples/motion/tideline/tideline.sequence.ts) is a
13-second 1080p30 project with transparent Anime.js layers, an ordinary SVG
underlay, and audio cues on an OpenCut track. It includes compatible path
morphs, staggered and clipped type, a drawn stroke, motion paths and layered
transitions. Its [asset credits](../examples/motion/tideline/ASSETS.md) travel
with the example.

```sh
opencut validate examples/motion/tideline/tideline.sequence.ts --json
opencut preview frame examples/motion/tideline/tideline.sequence.ts --frame 154 --quality quality --output tideline-frame.png
opencut render examples/motion/tideline/tideline.sequence.ts --quality quality --output Tideline.mp4
opencut package examples/motion/tideline/tideline.sequence.ts --resource ASSETS.md --output tideline-bundle
opencut package verify tideline-bundle
```

### Frame-scoped React props

Use `propSpans` on a long React placement when a value only applies to a
known part of the clip. Each span overrides the placement's base props
within a half-open interval of frames relative to its timeline start.

```ts
{
  id: 'opening-graphic',
  asset: 'title',
  at: 0,
  sourceOut: 1950,
  props: { title: '' },
  propSpans: [
    { startFrame: 0, endFrame: 304, props: { title: 'The new opening' } },
  ],
}
```

OpenCut renders these as independent layers on the same graphic source
clock. The component receives only the effective props for its current
span. After exporting a baseline with these spans, a title value edit
invalidates only the affected layer. Component code, imported styles,
and shared resource changes still invalidate each layer that uses them.
Keep components deterministic and independent of previous frame requests.

Use a stable clip ID, whole-frame boundaries, and normal playback speed.
Spans must be nonoverlapping and within the placement. Fades, placement
keyframes, transitions, and motion blur require separate placements.

### Static SVG

Use `{ kind: 'graphic', renderer: 'svg', path: './graphics/Mark.svg' }`
and a video clip with `duration` or explicit source points. Static artwork
holds its image throughout the placement. Supply a `viewBox` or positive
pixel dimensions. OpenCut supports basic geometry and paths, transforms,
strokes, local gradients, simple masks and clip paths, and `text` and `tspan`
elements with SVG font, positioning and alignment attributes. Text defaults
to bundled OpenCut Sans and OpenCut Emoji. The SVG worker sees only those
fonts and the font aliases declared on the asset. To use a local font,
declare `fonts: { Brand: './fonts/Brand.ttf' }` and set
`font-family="Brand"` in the SVG. Each TTF or OTF is limited to 2 MiB and
captured with the source for rendering and packaging.

Use the React renderer for embedded raster images, stylesheets, or
frame-driven SVG. Static SVG rejects external references, including
document-level `<?xml-stylesheet …?>` instructions. It also rejects XML
entity declarations, scripts, event handlers, animation, filters, and HTML.

### Templates

Reference a wrapper in [examples/graphics](../examples/graphics) or
make the built-in template the default export of your own TSX file.

```tsx
import { BarChart as Chart } from '@opencut/graphics/templates';

export { Chart as default };
```

A direct re-export from the template package or `export default Chart` also
works.

| Template        | Props                                                         |
| --------------- | ------------------------------------------------------------- |
| `LowerThird`    | `name`, `role`, optional captured `portrait` URL              |
| `StatisticCard` | `label`, `value`, `unit`, `detail`                            |
| `BarChart`      | `title`, `data` as up to six `{ label, value }` rows, `empty` |
| `Callout`       | `label`, normalized target `x` and `y`                        |
| `SectionCard`   | `heading`, multiline `body`                                   |

All accept `theme: 'dark' | 'light'` and optional `accent`, `ink` and `paper`
colors. Callouts also accept normalized `anchorX` and `anchorY`, and section
cards accept an optional captured `icon` URL. For direct template entries,
`validate` and `package` check asset defaults and resolved placement props
without launching Chromium. Templates embedded in a custom component
check their props during rendering.

A direct template sends its resolved placement props to Chromium once per
matching graphics surface. Changes to the props get a separate surface.
Each frame still mounts a fresh React tree and waits for images and fonts.
Existing portable bundles can continue sending props with each frame.

Templates scale with the logical surface and have bilingual defaults. Chart
labels ellipsize in a single line. Other text wraps, with clipping at the
surface edge for very long content.

### Preview, export and transfer

```sh
opencut validate graphics.sequence.ts --json
opencut preview frame graphics.sequence.ts --frame 65 --quality quality --output frame.png
opencut preview contact-sheet graphics.sequence.ts --output sheet.png
opencut preview graphics.sequence.ts --watch
opencut render graphics.sequence.ts --picture-cache ./render-cache --output final.mp4
opencut package graphics.sequence.ts --output ./bundle
opencut package verify ./bundle
```

For the checkout example, use `examples/video/graphics.sequence.ts` as the
definition and `--root examples` when packaging. OpenCut reuses a browser
within each render and bounds the source-frame memory cache. The existing
picture cache also stores verified graphic PNG samples, up to 256 MiB of
new samples per render. Source reuse depends on code, resources, props,
duration, rate, size, and the renderer. The cache directory can be shared
between exports. Previews use the same frame renderer as
export. Compare equivalent quality and size settings to separate animation
timing from normal MP4 compression differences.

A verified package includes editable local sources and a captured executable
React bundle. It renders without the original project's dependencies once the
matching Chromium Headless Shell and OpenCut runtime are installed. Use the
package manifest's `graphics` map to look up a bundle by asset ID. Add any
required project attribution and font notices with `--resource`. OpenCut carries
the license files of bundled Node dependencies in `graphics/notices.txt`
when available.
Verification checks inventory and hashes without executing the bundle.
Preview and export render the captured bundle in Chromium. Use packages
from sources you trust.

### Declarative scenes

Use a graphic asset with `renderer: 'scene'`.
Set `scene: { version: 1, units: 'px', children: [...] }`. Use
`defineGraphicScene` for contextual types.

- Children paint from first to last. Nested groups have their own opacity,
  transforms, clipping and time. Coordinates start at the logical surface's
  upper-left corner. A group's `origin` sets its transform pivot.
- Supported nodes are `group`, `rect`, `ellipse`, `path`, `image`,
  `media-frame`, `text` and `audio`. Each node requires a unique stable ID.
  There are at most 512 nodes, 16 levels and 16,384 characters per SVG path.
- Colors are hex RGB or RGBA, with `transparent` available. Supply
  `{ from, to, progress }` for color motion. Rectangles and ellipses also
  accept a linear gradient with ordered stops.
- Attach a rectangular, ellipsoidal, path or gradient mask to a node.
  Coordinates refer to its local logical surface. Fitting, alpha, blur,
  brightness, saturation and drop shadows operate inside that graphic.
  Pixels beyond the logical surface are clipped. Use a visual track group
  for compositing with underlying footage.
- An image or a font refers to a named local file in `resources`. A
  `media-frame` node refers to a name in the graphic's `mediaFrames` map.
  Each entry supplies a video asset ID and optional rational `offset` in
  seconds. OpenCut adds the offset to the graphic source time exactly and
  samples the covering frame from the pinned video. A sample exactly on a
  frame's presentation timestamp selects that frame. Nearby forward requests
  can share a lossless decode window on the pinned source clock. Use up to two
  references per graphic. An out-of-range sample reports a rendering error.
- Text takes explicit pixel bounds, size, color, alignment and optional
  font and stroke. Newlines break lines. Use `runs` for styled spans with
  separate font, weight and color. Apply motion to the text box or use a
  plain-text node for kinetic segmentation and timed highlights. Choose `overflow: 'fit'` to measure
  the text after font readiness and shrink down to `minSize`. Use
  `overflow: 'error'` to fail on overflow or `'clip'` to clip to its
  declared box. The default is clipping. `kinetic` animates graphemes, words
  or lines with explicit stagger and duration. `highlight` uses supplied
  character ranges and half-open source-frame intervals. Font choices
  determine glyph coverage. The browser uses the bundled Simplified
  Chinese fallback and the host's available emoji fonts.
- To use a preset, set `scene: { version: 1, units: 'px', preset: { name,
...parameters } }`. The preset lowers into the same node tree.
  `createPresetScene(preset, { width, height })` returns an editable tree.
  The direct `renderer: 'template'` form accepts the existing template name,
  props, duration and resources. Both forms work directly in JSON.

| Scene preset                                               | Required parameters                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `title-sequence`, `lower-third`, `device-card`, `end-card` | `title`, with optional `subtitle`                                     |
| `statistic`                                                | `label`, `value`, with optional `unit`                                |
| `bar-chart`, `line-chart`                                  | `title` and two to eight `rows` of `{ label, value }`                 |
| `callout`                                                  | `label`, normalized target `x` and `y`                                |
| `split-screen`                                             | `first` and `second` image resource names                             |
| `waveform`, `spectrum`                                     | `audioAnalysis` on the asset, with optional preset `title` and `gain` |

Presets accept `accent`, `ink`, `background`, a resource `font`, and
`revealFrames`. Scene positions and durations use local source frames.
`timing` maps parent to child time using `at`, optional `duration`, `in`,
`speed`, and `cycle`. Shape positions and numeric layout, mask and effect
values can use a channel such as
`{ keys: [{ at: 0, value: 16 }, { at: 24, value: 120 }] }`. The optional
outgoing `easing` can be a named easing, `{ type: 'cubic-bezier', x1, y1,
x2, y2 }`, or `{ type: 'spring', mass, stiffness, damping, duration }`.
Spring duration is in seconds and defines the simulated interval within
the segment. The sampler anchors both endpoints and retains overshoot.
Property limits apply after interpolation. For motion on the whole clip,
see [visual keyframe easing](#visual-keyframe-easing).

Channel `before` and `after` accept `clamp`, `extend` and `identity`.
`extend` uses the adjacent segment's linear slope. `identity` passes
through the mapped source coordinate. Channels can delay, change speed and
repeat with `cycle: { mode: 'loop' | 'ping-pong', duration }`. Use a path
node's `draw` to reveal a stroke. A node's `follow` accepts a path, progress
and optional orientation along the tangent. The SDK also exports
`interpolate`, `interpolateColor`, `sampleMotion`, `sequenceTime`,
`staggerTime`, `cycleTime` and `seededVariation`.

### Sampling and capture

Scenes and Lottie use the exact graphic source clock. A trusted
React asset can opt in with `sampling: 'exact'` and read
`useGraphicExactTiming()`, an exact seconds fraction. Existing
`useGraphicFrame()` and `useGraphicTiming().seconds` keep their floored
project-frame grid values. Export FPS overrides resample the finished
picture. The graphic clock controls only the graphic surface.

Set `motionBlur: { samples: 8, shutterAngle: 180 }` on an exact-sampled
asset to expose distinct times centered around each project frame. Use
2–12 samples, a shutter angle of 1–360 degrees and a logical surface of at
most 2,073,600 pixels. Samples outside the placement or transition window
are discarded and the remaining exposure weights are normalized.
Captured surfaces accumulate in premultiplied linear-light sRGB.
The render stages the combined graphic once and applies the ordinary
outer clip transform. Source media and the outer transform use their
existing frame sampling.

The browser host prepares one bounded surface at a time, seeks at an
explicit sample, waits for readiness associated with the request, and
captures it with transparency. During one render, an identical exact-time
sample from pinned video can reuse the PNG resource within a bounded cache.
React components can call
`useGraphicReadiness()` and register a promise synchronously from a
layout effect. Resolve it after the work needed for that frame, such as
canvas drawing, completes. The runtime also waits for required fonts and
images. A frame timeout, crash or cancellation closes the owned browser.
Adapters dispose their surface when it is replaced or the render ends.
See [ReadinessDial.tsx](../examples/motion/ReadinessDial.tsx).

### Lottie

The optional runtime is Lottie Web 5.13.0. Use the
matching pinned Chromium installation and check `doctor --json`.
A portable package carries validated inputs and captured executable
bundles, and its notices inventory records bundled dependency terms.

- `renderer: 'lottie'` takes a local `.json` vector animation, up to 4 MiB.
  The supported subset includes 2D shape layers with groups, ellipses,
  rounded rectangles, paths, fills, strokes, transforms and trim paths.
  Expressions, external or embedded image assets, text layers, repeaters,
  masks, mattes, effects, layer parenting, dashed strokes and time-remapping
  are outside this subset. The adapter applies the authored intrinsic
  `fr`, `ip` and `op`, with `outOfRange: 'hold' | 'loop' | 'error'`.
  For compiled assets, `opencut timeline inspect ... --frame N --json`
  reports source sample times, dependency key, renderer and logical
  dimensions. Declarative text boxes are sampled in their parent scene space.
  `opencut doctor --json` lists graphics versions, prerequisites
  and limits, with JSON Schemas in the `graphicsSchemas` object.

### Audio-dependent graphics

Declare `audioAnalysis: { version: 1, source: 'mix', window: 2048, hop: 256,
waveform: 128, bins: 48 }` on a scene or trusted React asset. `source: {
track: 'music-track' }` selects a single explicit audio or video track
after its ordinary clip trims, gain, timing and effects. The mixed source
uses the resolved music selection. With Professional Dialogue Mix enabled,
it also uses the export channel count, sample rate, and AAC bitrate.
Analysis uses timeline seconds and measures the resolved signal at 48 kHz.
The bundled media engine analyzes signed peak waveform buckets, RMS,
and linear FFT magnitudes from centered Hann windows. It streams PCM
from FFmpeg and caches the resulting features. FFT bin `i` represents
`i × 48000 / window` Hz. Nearby hop results interpolate on the timeline.
Explicit `beats` are increasing rational timeline seconds. A beat is
active for the project frame covering its time.

[`--audio-copy`](PRODUCT.md#copy-an-approved-audio-mix) replaces the soundtrack
after timeline analysis, so preflight blocks `source: 'mix'` graphics,
including those in transitions. To keep a waveform aligned to the final
mix, use `--audio-from` with a matching timeline. A graphic targeting
`{ track: 'music-track' }` continues to follow that timeline track even
when the copied soundtrack differs.

Scene audio nodes support `waveform`, `spectrum`, `rms` and `beat`.
Trusted React graphics can read `useGraphicAudio()`. Audio flows from the
compiled sources to analysis and then to graphics. An analysis references
an audio track or the mix. Graphic assets supply no audio. The audible mix
remains in the shared media pipeline. Analysis identity includes resolved
inputs, routing, timing, processing and analysis settings. For a mixed source
with Professional Dialogue Mix enabled, changing the export channel count,
sample rate, or AAC bitrate invalidates the analysis and affected picture
cache entries. Beat marker changes invalidate picture samples while retaining
the reusable FFT. OpenCut stores verified analysis features in the recipe
cache for reuse across CLI runs.

Live Preview tracks which clips feed each track-specific graphic. For
example, moving a named clip from `dialogue` to `music` can change a meter
listening to `dialogue` even if the audible mix sounds identical. OpenCut
refreshes the sections showing that meter, including transitions that use
it. This also applies when reopening a preview with cached sections.

### Reuse a settled graphic

A React graphic can declare source-frame intervals whose transparent pixels
stay constant. For an end card that settles on source frame 156 of a
360-frame graphic, add this to the graphic asset.

```ts
staticRanges: [{ startFrame: 156, endFrame: 360 }],
```

The intervals are ordered, non-overlapping and end-exclusive. OpenCut uses
one transparent sample for a hold and still evaluates the enclosing clip's
transforms and transitions at each timeline frame. At an exposure boundary,
motion-blur samples that cross the hold edge use normal sampling.
Audio-driven graphics and graphics with live video frame inputs use normal
sampling. A change to the graphic code, its resources, props, or sampling
settings invalidates the held sample. Use this only for verified static
pixels and compare the first and final hold frames with normal sampling.

JSON render reports include `graphicSampling` with the hold fills and
subsequent reuses performed during the render.

### Migrate 3D projects

The Three.js renderer, its scene types and full-frame GLSL passes have been
removed. Existing `renderer: 'three'` definitions and portable bundles using
that adapter require migration. Keep a copy of the original project and its
matching OpenCut version until you have verified the replacement.

1. Render the camera, model, lighting and effects in ASD3D. Match the source
   canvas, rational frame rate, first frame and duration, including transition
   handles. For transparency, supply straight-alpha RGBA frames through an
   [external frame renderer](#external-frame-renderers). For opaque shots,
   export a BT.709 SDR movie.
2. For a finished movie, run `opencut project import . --asset-id hero --media-kind video --input-file ../renders/shot.mp4` from the channel root.
   Substitute the existing clip's asset ID for `hero`. Remove the old inline
   declaration so the clip resolves to the catalog. Reuse that ID in other
   shots. For transparent frames, keep the external renderer declaration.
   Remove the old scene, shader, resource and sampling fields. Bake any effects
   that depended on source footage, or port them to a 2D frame provider.
   Keep trims, transforms, audio and timeline timing in OpenCut.
3. Rebuild packages from the edited definitions. Check first, last, cut
   and transition frames, alpha edges and sync against the prior render.
   Recreate cached pictures and delivery reports for the new sources.

### Frame-driven SVG projects

Start with [the chart](https://github.com/dante-teo/opencut/tree/main/examples/chart) (`edit.sequence.ts`, `Chart.tsx`, manifest and lock) or [the roll](https://github.com/dante-teo/opencut/tree/main/examples/roll) (also `cut.ts`, nested artwork, JSON palette, synthetic footage and sound). Copy the project including `opencut.json` and any `profiles/` directory. Leave out `node_modules/` and `.opencut/`. Use Node 24.12.0, pnpm 11.20.0 and an installed OpenCut CLI. Follow [optional Chromium setup](#install-the-optional-react-browser) for both. From the checkout root:

```sh
cd examples/chart
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts
opencut doctor --json
opencut preview edit.sequence.ts --watch --ui
# In another terminal in the same project directory:
opencut preview frame edit.sequence.ts --frame 42 --quality quality -o frame.png
opencut preview clip edit.sequence.ts --from 36 --to 48 --size 720 --quality quality --picture-cache ./cache -o range.mp4
opencut render edit.sequence.ts --picture-cache ./cache -o final.mp4
# Use a fresh destination; stop if packaging fails.
opencut package edit.sequence.ts --output ../chart-bundle && opencut package verify ../chart-bundle
# Transfer only chart-bundle to a clean runtime host. From its parent:
opencut package verify ./chart-bundle && opencut render ./chart-bundle/opencut.bundle.sequence.ts -o chart-relocated.mp4
```

For example, keep `Chart.tsx` and replace `edit.sequence.ts` with this trimmed placement:

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: { width: 720, height: 1280, frameRate: 30 },
  assets: {
    plot: {
      kind: 'graphic',
      renderer: 'react',
      sampling: 'exact',
      path: 'Chart.tsx',
      durationFrames: 90,
      props: { amplitude: 120 },
    },
  },
  tracks: [
    {
      type: 'video',
      clips: [{ asset: 'plot', at: 12, sourceIn: 6, sourceOut: 90 }],
    },
  ],
});
```

Replace the path generator, not the timeline. `useGraphicTiming()` already accounts for placement and trim. Divide `exactSourceTime.numerator` by its denominator for continuous seconds; `seconds` follows the integer source frame even at fractional speed. React remounts per request. Share only immutable inputs, never an advancing player. Keep a fixed design viewBox, use timing width/height for the surface and leave fit/crop to the clip. For 4K60 derive the definition with `createDelivery`, as in `roll/delivery.sequence.ts`; changing encoder fps alone does not create new poses.

Prefer JSX paths. For trusted self-contained SVG strings use the encoded `<img>` in `roll/Roll.tsx`: local gradients, masks and clips stay in one image document. Encoding is not sanitization. Never inject arbitrary XML into the DOM. Declare files in `resources`; don't depend on external URLs, scripts or fonts inside an image. The host waits for image decoding and document fonts; register additional promises with `useGraphicReadiness()`. For missing imports install from the consumer directory, not the workspace. For blank images check XML, fragment IDs and resource names. Edit files on disk, not in the read-only review UI.

#### 逐帧 SVG 项目

复制[图表](https://github.com/dante-teo/opencut/tree/main/examples/chart)或[翻滚示例](https://github.com/dante-teo/opencut/tree/main/examples/roll)，不要复制 `node_modules`。按上方命令在示例目录独立安装锁定依赖，按[浏览器说明](#install-the-optional-react-browser)安装 Chromium Headless Shell。使用 `edit.sequence.ts` 编排轨道，修改 TSX 或其导入的图形文件，在只读预览中检查。`preview clip` 的结束帧不包含在范围内。打包后只需将 `chart-bundle` 或 `roll-bundle` 复制到有相同运行环境的新位置，验证后渲染，无需原项目依赖。

`useGraphicTiming()` 已处理位置、裁剪和变速。连续运动用 `exactSourceTime` 分子除以分母得到秒数；`seconds` 对应整数源帧。每次请求都会重新挂载，不要依靠上一帧。固定设计坐标 `viewBox`，按请求尺寸绘制；用 `createDelivery` 派生交付版本。优先用 JSX；可信的完整 SVG 可编码为独立图片，保留内部渐变、蒙版和裁剪引用。编码不是清洗，切勿注入外部 XML。通过 `resources` 声明本地文件，不依赖网络。导入失败时检查示例目录的安装；空白图片请检查 XML、引用 ID 和资源名。

### External animation

For Node Canvas, native dependencies or sequential RGBA output, see the
[three-shot workflow](#cut-an-external-animation-by-shot). Generate
ordinary video assets externally and use one SDK definition for review and
delivery. OpenCut handles picture assembly and continuous audio. For a
renderer that can answer independent frame requests in the offline worker,
use the provider interface below.

### TypeScript frame providers

Copy [overlay.sequence.ts](../examples/provider/overlay.sequence.ts) and
[stripe.ts](../examples/provider/stripe.ts) beside a two-second or longer
`footage.mp4`. With the graphics runtime and pinned Chromium installed, run:

```sh
opencut preview frame overlay.sequence.ts --frame 15 --output stripe.png
opencut render overlay.sequence.ts --output overlay.mp4
```

The second video track paints a moving translucent stripe above the footage.
Version 3 assets use `kind: 'graphic', renderer: 'provider', path: 'stripe.ts', durationFrames: 60`.
Only load trusted code. The default function executes in the same offline
graphics worker as other adapters, not in Live Preview. Use static local
imports for helpers and `resources: {palette: 'colors.json'}` for external
inputs. These are captured and hashed with the module. Read
`request.resources.palette` as a data URL. Don't fetch undeclared inputs.
See the [SDK contract](ARCHITECTURE.md#frame-providers) for pixel and timing rules.

### External frame renderers

Use a trusted local script when your effect needs Python, OpenCV or other
native libraries. OpenCut requests the pixels it needs and handles placement,
compositing, audio and delivery. A script can paint an entire shot or just
a transparent overlay. No intermediate video is required.

**Only enable this for projects you trust.** The interpreter runs unsandboxed
with your account's permissions. Set `OPENCUT_FRAME_RUNTIME` to an absolute
executable path, such as `/path/to/venv/bin/python`. OpenCut passes the
absolute script path as its only argument and starts it in the definition
directory. All external graphics in that process use the same interpreter.
[Packaging](PRODUCT.md#portable-projects) fails if the definition contains an external renderer.

#### Try a 0.6-second preview

From a [built checkout](PRODUCT.md#opencut-quick-start), use the [sweep definition](../examples/provider/sweep.sequence.ts),
[Python 3 script](../examples/provider/sweep.py) and [palette](../examples/provider/palette.json).
They need no footage, third-party Python packages or Chromium. Run from the
repository root. The subshell keeps the interpreter setting local to this run.

```sh
(
  set -e
  export OPENCUT_FRAME_RUNTIME="$(command -v python3)"
  video=examples/provider/sweep.sequence.ts
  out="$(mktemp -d)"
  echo "$out"
  node apps/cli/dist/index.js preview frame "$video" --frame 30 -o "$out/middle.png"
  node apps/cli/dist/index.js preview clip "$video" --from 12 --to 48 --size 540 --quick -o "$out/preview.mp4"
  node apps/cli/dist/index.js render "$video" -o "$out/final.mp4"
)
```

The light crosses the center at frame 30. The preview contains frames 12
through 47, or 36 frames at 60 fps. The full export contains 60 frames at
1080 × 1920. To iterate, change `props.speed` in the definition and rerun
the short preview. For continuous review, use the same interpreter setting with
`opencut preview edit.sequence.ts --watch --ui`.

#### Declare the inputs for a shot

In a project target, put an entry like this under `assets`. Paths
resolve relative to the definition. Use the project frame rate and omit
`width` and `height` to inherit the canvas dimensions.

```ts
const portrait = {
  kind: 'graphic',
  renderer: 'external',
  path: 'render.py',
  durationFrames: 480,
  resources: { helper: 'light.py', points: 'points.npy', plate: 'take.mov' },
  props: { speed: 1.25 },
} as const;
```

Place it on a video track with `{ asset: 'portrait', at: 0, sourceOut: 480 }`.
Clip props override asset defaults. A file in `resources` supplies a path to
the script. OpenCut does not decode that file or mix its audio automatically.

#### Pixel protocol v1

Read one UTF-8 JSON object per line from stdin. The following example is
formatted for readability. It requests the middle of the sweep at preview size.

```json
{
  "version": 1,
  "frame": 30,
  "frameRate": { "numerator": 60, "denominator": 1 },
  "durationFrames": 60,
  "sourceTime": { "numerator": 1, "denominator": 2 },
  "logicalWidth": 1080,
  "logicalHeight": 1920,
  "width": 302,
  "height": 540,
  "props": { "speed": 1 },
  "resources": { "palette": "/project/palette.json" },
  "format": "rgba8",
  "alpha": "straight"
}
```

- Use `sourceTime` for exact seconds after trimming and speed changes.
  `frame` is the zero-based source frame rounded down. Requests can skip,
  repeat or go backward. See [provider timing](ARCHITECTURE.md#frame-providers).
- Lay out the shot at `logicalWidth` × `logicalHeight`. Write exactly
  `width * height * 4` bytes to stdout, starting at the top left in row
  order. The example needs 652,320 bytes. Use straight alpha, so a half-opaque
  red pixel is `[255, 0, 0, 128]`. Send no header or trailing newline.
- Flush stdout after every frame. Send diagnostics to stderr. Keep reading
  requests so expensive imports and tracking data can stay in memory.
  OpenCut can restart the process between requests.
- Each request has a 30-second deadline, including startup on the first
  request. Cancellation and timeout stop the renderer process group,
  including helpers that remain in it. Precompute expensive tracking data
  and declare it as a resource if initialization exceeds the deadline.

#### Watch, cache and cleanup

OpenCut separates cached samples by source time and raster size. Changes to
the script, declared file identities or interpreter invalidate the whole
provider. For independent edits, use separate assets for separate shots.
Use `--picture-cache` to [reuse source frames across renders](#preview-export-and-transfer).

Watch mode tracks the configured interpreter path even if the file is
missing. Installing or replacing the interpreter at that path triggers a
retry. Restart the watcher to change `OPENCUT_FRAME_RUNTIME` itself.

Before cleanup, run `opencut inspect dependencies edit.sequence.ts --json`.
Keep the script, source clips, imported helpers, arrays and matrices.
List every file the script reads in `resources` so OpenCut can track it.
Record library versions separately. If a library update changes the pixels,
change a version prop to invalidate cached frames.

## Motion compositions

Start with [motion direction](#direct-a-shot) and the [animated recipe gallery](#sample-a-movement).

### Render the README animations

Both examples use original SVG artwork. They need the [React graphics browser](#install-the-optional-react-browser) and no footage. From the root of a [built checkout](PRODUCT.md#opencut-quick-start), run these commands with fresh output filenames.

```sh
node apps/cli/dist/index.js render examples/motion/studies/garden.sequence.ts -o bloom.mp4
node apps/cli/dist/index.js render examples/motion/studies/studies.sequence.ts -o studies.mp4
```

- **Bloom** runs for five seconds at 960×540 and 24 fps. Edit [Garden.tsx](../examples/motion/studies/Garden.tsx) to change the button press, growth and petals. The percentage and meter share one progress value.
- **Kinetic studies** runs for six seconds at 640×360 and 24 fps. Edit [studies.tsx](../examples/motion/studies/studies.tsx) for timing and [Art.tsx](../examples/motion/studies/Art.tsx) for the letters, cards and colors. Keep the files together when copying this example.

For a quick check, inspect the cards as they cross at frame 70. Change the sign of `arc` in `studies.tsx` and preview the same frame under a new filename to compare the two paths.

```sh
node apps/cli/dist/index.js preview frame examples/motion/studies/studies.sequence.ts --frame 70 -o crossing.png
```

### Other compositions

Each `.sequence.ts` file contains an editable composition. `waterline` and
`signal` define parameterized variants. `relay` uses the optional Lottie adapter. `readiness.sequence.ts` contains
a custom React canvas graphic with explicit sample readiness.

For the comparison group, prepare the shared footage, audio and adapter
fixtures with `python3 tests/reference-motion/fixtures.py` from a checkout.
The two footage inputs are credited to the White House and the National
Park Service. This command verifies their pinned hashes. Generated media
goes into `tests/fixtures/generated/reference-motion/assets/`.

```sh
opencut validate examples/motion/waterline.sequence.ts --json
opencut preview frame examples/motion/prism.sequence.ts --frame 27 -o prism.png
opencut render examples/motion/waterline.sequence.ts --params examples/motion/waterline-alt.params.json -o waterline.mp4
opencut package examples/motion/relay.sequence.ts --root . -o relay-bundle
```

Use the [graphics reference](#graphics) for the authoring
contract. Run `python3 tests/reference-motion/compare.py --help` for the decoded
comparison checks.

#### Regenerate the comparison examples

From the repository root, run `pnpm exec node tests/reference-motion/examples.mjs`.
This overwrites the Field Notes, Prism, Waterline and Signal definitions and
both `*-alt.params.json` files in this directory. Copy a definition before
experimenting if you want to keep your edits.

For changes that should survive regeneration, edit the
[scene generator](../tests/reference-motion/examples.mjs),
[Field Notes captions](../tests/reference-motion/field-captions.json) or
[Waterline chart](../tests/reference-motion/station-chart.ts).
The chart helper builds both the default and alternate readings. Review
`git diff -- examples/motion` after regenerating to catch unintended changes.

## Roll and impact

Use the [graphics commands](#frame-driven-svg-projects) with this directory instead of `chart`, using the roll-specific package commands below. For manual rendering, first create the synthetic inputs here with FFmpeg (no overwrite):

```sh
ffmpeg -n -f lavfi -i 'testsrc2=size=360x640:rate=60:duration=3' -pix_fmt yuv420p plate.mp4
ffmpeg -n -f lavfi -i 'sine=frequency=1200:sample_rate=48000:duration=0.2' -af 'afade=t=out:st=0:d=0.18' hit.wav
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts
opencut preview edit.sequence.ts --watch --ui
```

Edit `shield.ts` (imported by `art.ts`) or the declared `palette.json` while reviewing. `Rail.tsx` is independent. In `cut.ts`, move `impact` from 42 to 51: contact and tone move from 1.4 to 1.7 seconds. The clip starts at 12 with six frames trimmed. Only the definition converts this cue to source time. The delivery profile uses the native 60 fps plate.

```sh
opencut preview frame edit.sequence.ts --profile delivery --frame 84 --quality quality -o contact.png
opencut preview clip edit.sequence.ts --profile delivery --from 80 --to 90 --size 720 --quality quality --picture-cache ./cache -o contact.mp4
opencut render edit.sequence.ts --profile delivery --picture-cache ./cache -o delivery.mp4
```

Package into a fresh destination, separate from the chart. Stop if packaging fails.

```sh
opencut package edit.sequence.ts --output ../roll-bundle && opencut package verify ../roll-bundle
# Transfer only roll-bundle to a clean runtime host. From its parent:
opencut package verify ./roll-bundle && opencut render ./roll-bundle/opencut.bundle.sequence.ts -o roll-relocated.mp4
```

Asdtoon 0.3.2's `dist/scene.d.ts`, `dist/scene.js` and `docs/API.md` specify `scene.renderSVG(time, size, idPrefix)`: a number is seconds, not `frames(index)`. The scene owns the 720 × 1280 viewBox; size sets the requested surface. One scene item keeps definitions and references together. Each request builds a private scene around immutable original vector art. Each image is a separate SVG document, so the stable `roll-` prefix can repeat across clips. Do not import the Node writer. The hex check validates a palette value, not arbitrary SVG.

## Cut an external animation by shot

Use an external renderer when the animation depends on Node libraries, local files
or a sequential frame stream. This example uses Node 24, FFmpeg with libx264 and FFprobe.
Run the commands in this directory with the updated OpenCut CLI on PATH.
From a built checkout you can use `pnpm exec node ../../apps/cli/dist/index.js`
in place of `opencut`.

[shots.ts](../examples/external-animation/shots.ts) uses the original 24 fps clock. The three spans are
[0, 24), [24, 48) and [48, 72). End frames are exclusive. The generator
paints the global frame number into eight squares above a moving bar.
Each file starts at local frame zero. [cut.sequence.ts](../examples/external-animation/cut.sequence.ts) places it
at the global start and uses the span length as its source out point.
One continuous 48 kHz audio file carries a short sync pulse at each cut.

If your renderer already writes numbered JPEG or PNG backgrounds, you can
[upscale the sequence directly](PRODUCT.md#upscale-an-image-sequence)
before adding overlays. Keep the shot list’s frame rate when assembling
the results. The example below streams frames straight to the encoder and
does not require the optional upscaling step.

### Generate and review

Start with an unused `generated/` directory. The small delivery size keeps this
fixture quick. Replace the drawing loop with your own renderer and stream large
shots to the encoder to bound memory. This example pins `--encoder software`
because the final check compares decoded stream hashes across independent
renders. For ordinary delivery, omit the flag to try hardware first.

```sh
pnpm exec node generate.ts
opencut render plan cut.sequence.ts --params review.json -o generated/review.mp4 --encoder software --json > generated/review.plan.json
opencut render cut.sequence.ts --params review.json -o generated/review.mp4 --encoder software
pnpm exec node verify.ts generated/review.mp4
```

Expect three intentional 2× warnings. The review files are 160 × 90 and the
shared canvas is 320 × 180. The verifier decodes all 72 frame IDs, including
23/24 and 47/48. It checks both stream starts and durations, each video
presentation timestamp and the continuous audio sample clock. Each pulse
must land within 1 ms of its corresponding delivered frame. A duplicate,
skipped or mistimed picture fails even when the total duration is correct.

### Deliver and change one shot

Omit the review parameters to use native-size sources. Inspect `videoResolution`
and `warnings` in the saved plan before running the matching render.

```sh
opencut render plan cut.sequence.ts -o generated/base.mp4 --encoder software --picture-cache generated/cache --json > generated/base.plan.json
opencut render cut.sequence.ts -o generated/base.mp4 --encoder software --picture-cache generated/cache
pnpm exec node verify.ts generated/base.mp4
```

The next command overwrites only the two generated middle-shot files, changing
the background to orange. Keep the same shot list and continuous audio.

```sh
pnpm exec node generate.ts revise
opencut render plan cut.sequence.ts -o generated/revised.mp4 --encoder software --picture-cache generated/cache --json > generated/revised.plan.json
opencut render cut.sequence.ts -o generated/revised.mp4 --encoder software --picture-cache generated/cache
pnpm exec node verify.ts generated/revised.mp4
```

The generator reuses opening and closing **source files** by leaving them alone.
OpenCut independently checks **composited picture ranges**. Look for reused,
rendered and reused in `generated/revised.mp4.render.json` under `pictureRanges`.
Changing shared overlays or render settings can invalidate additional ranges.

For a clean comparison, render the revised definition without the cache and
compare decoded video and audio hashes on the same machine.

```sh
opencut render cut.sequence.ts -o generated/clean.mp4 --encoder software
ffmpeg -v error -i generated/revised.mp4 -f streamhash -
ffmpeg -v error -i generated/clean.mp4 -f streamhash -
```

Archive the actual definition, imported shot list, parameters, source versions,
plan and matching MP4 report together. The report records tool versions and
resolution measurements. Keep the original animation project for changes to
performance or baked captions. The timing check only covers this synthetic cut.

## Professional Dialogue Mix

### Versioned local audio operations

Run `opencut audio capabilities --json` without a project. Run `opencut audio inspect lesson.sequence.ts --json` to inspect the compiled timeline. The SDK exposes the same operations through `await runAudioOperation('inspect', { definition: 'lesson.sequence.ts' })` from `@opencut/sdk`.

The foundation supports `capabilities`, `inspect` and `revise`. Discovery reads executable versions, hashes local files, queries the FFmpeg filter list and reads installed Python package metadata. It does not install software, download checkpoints or load checkpoint code. It can take time proportional to the size of local binaries and checkpoints. A null license means the license has not been established. An available executable does not establish model quality or domain support.

| Resource           | Discovery evidence                                                                                       | Limits                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| FFmpeg and FFprobe | Executable digest and version, FFmpeg audio filter inventory                                             | Local executables only                                                                      |
| DeepFilterNet      | Absolute `OPENCUT_DEEPFILTER`, embedded executable digest and optional `OPENCUT_DEEPFILTER_MODEL` digest | Existing adapter uses 48 kHz signed 16-bit WAV. Stereo and inference require qualification. |
| HTDemucs           | `OPENCUT_AUDIO_PYTHON` package metadata and cached checkpoint under `TORCH_HOME`                         | 600 seconds. Domain and inference remain unverified.                                        |
| Bandit v2          | ELUATE metadata and pinned multilingual checkpoint digest                                                | 600 seconds. Model license CC-BY-SA-4.0.                                                    |

`available` means the reported probe succeeded. `unavailable` means a resource was missing or inaccessible. `incompatible` means the observed identity or version failed a check. `unverified` means more evidence is needed. The `denoise` stage uses the local DeepFilterNet speech model.

#### Trace an audio finding to the source

Run `opencut audio analyze lesson.sequence.ts --request analyze.json --json`. For a clip named `note`, this request checks pitch from 0.25 to 1.25 seconds on the timeline.

```json
{
  "version": 1,
  "scope": {
    "kind": "clip",
    "id": "note",
    "startSample": 12000,
    "endSample": 60000
  },
  "categories": ["pitch"]
}
```

Use each finding’s `startSample` and `endSample` to locate it on the timeline. Both are measured from timeline zero at 48 kHz, even when the request starts later. The end sample is exclusive.

To find the corresponding audio in the original recording, match each `sourceRanges[].sourceId` to `sources[].sha256`. For example, at 30 fps a normal-speed clip placed at frame 6 and trimmed to start at source frame 15 has a nine-frame offset. With no route delay, add 14,400 samples to both timeline boundaries. A finding starting at sample 12,000 begins at sample 26,400 in the recording.

A finding can span several sources. Retimed clips can appear in `entities` without a corresponding source range. Use the timeline boundaries to review those clips.

#### Audio verification

Run `opencut audio verify lesson.sequence.ts --request verify.json --json` or use the [SDK verification example](ARCHITECTURE.md#verify-audio-deliveries). Verification is read-only. Keep the definition, parameters, source files and requested timeline interval fixed. Live Preview remains a review surface.

The authorized host supplies the current `factory-inputs/candidate.json` record separately from the audio request. For the CLI, pass its JSON text in `OPENCUT_FACTORY_CANDIDATE`. For the SDK, pass the parsed record as `factoryCandidate`. The record contains `tree` and `candidateSha256`. The latter is the host's SHA-256 digest of the recursive, NUL-delimited tree listing. The application validates their format and relies on the host to establish their correspondence to the current source export. Compare both fields with `audio capabilities --json` and the independent host receipt. Never reuse an identity from a previous build.

1. Inspect the definition and retain its `revisionId` and explicit scope. Render the same range twice using separate new WAV paths and save each complete `audio render` JSON report. Retain the corresponding distinct encoded preview and export files. Preserve processing context, automation, processor delay and tails when choosing the range.
2. Build `verify.json` from the [quality candidate format](#evaluate-a-rendered-candidate). Set `version` to `1`, `expectedRevisionId` to the inspected revision and `scope` to the shared scope. Use `preview` and `export` in place of `baseline` and `candidate`. Give them different IDs, the same revision and a required `delivery` each. Include `definition`, `pcm` and `renderReport` on each. Each asset needs its actual `path` and lowercase `sha256`. Omit `truth` and `findingIds`. Optional `constraints` use the quality metric names, operators and exact units below, with up to 64 entries. No additional constraints apply by default.
3. Run verification with the current host identity. Retain `evidenceSha256`, the complete report and the host receipt together. Replay against unchanged input bytes, settings, backend identities and scope. A new source export needs a fresh host record and new evidence.

Verification uses the local quality pipeline, including hashing, rendering, decoding and metering. It requires the local media engine, FFmpeg and FFprobe plus the backends required by the revision. Budget for both 48 kHz stereo windows and their decoded deliveries, up to 8,388,608 sample frames per window. Each render report must fit 8 MiB. Runtime grows with the source bytes hashed and audio duration. Missing resources require a hold until available offline.

A passing report requires `status: "complete"`, `verified: true`, valid quality evidence, zero measured PCM and decoded offsets in samples and zero PCM maximum absolute error in linear full scale. `comparedSamples` counts stereo frames. An exact match has `rmsErrorDbfs: null` because zero has no finite logarithm. `decoded.preview` and `decoded.export` measure each delivery against its PCM. `decoded.codecDelta` compares the decoded deliveries directly. Report codec differences separately. The supplied WAVs alone cannot prove what entered each encoder. Independent decoded preview/export checks and offline builds remain required on the same tree.

`UNAVAILABLE` on `candidateSha256` requires a hold for the authorized host record. `STALE_INPUT` requires fresh evidence for the current revision. `PARTIAL_OUTPUT`, `CORRUPT_OUTPUT` and `LAYOUT_MISMATCH` require complete, intact, compatible artifacts. `VERIFICATION_FAILED` means a required check failed or remained unknown. Inspect `diagnostics` and `checks` on any nonzero exit. Verification never grants listening or release approval. `releaseApproved` remains false.

#### Compare rendered revisions

Run `opencut audio compare original.sequence.ts --request compare.json --json` or `runAudioOperation('compare', { definition, request })`. Start with the quality request below, replace `candidate` with `candidates` containing 1–16 renders with distinct IDs, and omit `truth` and `findingIds`. Keep one unchanged `baseline`, identical scope and context, and optional quality constraints. Budget for independent quality verification per candidate plus another decode and meter pass per eligible render. Pair count grows quadratically.

Inspect `evaluations` and `absolute` for authored PCM and decoded delivery results. `match` reports downward gains to the quietest measurable integrated LUFS. Float copies receive no limiting and must remeasure within 0.3 LU. `pairs` use ascending IDs and right minus left deltas. Check `comparable`, `reasons`, confidence and uncertainty before interpreting any difference. Silence, missing evidence and failed alignment cannot establish improvement. Gain alone cannot demonstrate better quality.

Optionally add `reference` with an explicitly authorized local 48 kHz stereo PCM WAV `path`, its lowercase `sha256` and `authorized: true`. The default interval covers the whole file. `startSample` is inclusive and `endSample` exclusive on the 48 kHz grid. The full decode must fit 64 MiB and the operation budget. `features` defaults to `["tone","level","dynamics"]`. Reference deltas subtract the render from the reference. Inspect relative octave power in dB, gated LUFS, loudness range in LU and crest factor in dB. Short intervals, different activity and poor spectral overlap reduce confidence. Similar aggregates cannot establish common material. No reference samples enter the revision or report.

`adjust` defaults to false. Only level matching can propose a mix master, limited to 2 dB gain change, with no allowed limiting or loudness range loss. Tone and dynamics remain diagnostic. Incompatible constraints or insufficient evidence can leave no proposal. Recheck the proposed revision using quality and decoded delivery before use. Bypass the new master with `enabled: false` or retain the unchanged revision. Comparison never applies a revision or selects a winner.

#### Evaluate a rendered candidate

Run `opencut audio quality original.sequence.ts --request quality.json --json` or call `runAudioOperation('quality', { definition, request })`. First save complete JSON reports from `audio render` for the unchanged definition and proposed revision over the same scope. Use their exact `revisionId` values and WAV output hashes. Hash each saved report separately with SHA-256. Supply the shared scope and limits plus `baseline` and `candidate`, each containing `id`, `definition`, `revisionId`, `pcm` and `renderReport`. Each asset is an object with `path` and lowercase hexadecimal `sha256`. Use absolute paths to avoid working-directory ambiguity. Supply `delivery` on both candidates to include decoded delivery checks. Optional `truth` is an aligned clean synthetic PCM asset. Optional `findingIds` select current baseline analysis intervals. Without truth or selected findings, improvement cannot be demonstrated.

For example, add `"constraints":[{"metric":"truePeakDbtp","operator":"lte","value":-1,"unit":"dBTP"},{"metric":"clippedSamples","operator":"eq","value":0,"unit":"count"}]` to the request. Operators are `lte`, `gte` and `eq`. Unknown required measurements fail compliance. Check `status`, `valid`, `failures`, `conflicts` and `improvement` separately. The operation makes no selection or revision.

Use standalone 48 kHz stereo WAVs covering exactly the requested half-open sample range. Each decoded stream is limited to 64 MiB. Independent analysis, fresh renders of both revisions and loudness metering consume temporary space and time. Both reports must match the independently rendered WAV hashes and the ordered applied and bypassed stage lists. A complete status alone cannot establish execution. Delivery streams must begin at zero and match the requested duration. AAC decoder suffix padding is reported separately. Picture checks compare presentation bounds and cannot verify depicted events. Positive offsets mean late audio. The correlation search spans up to 1024 samples either way and never realigns the signal.

Absolute LUFS, dBTP and clipping measurements retain authored level. Matched waveform, spectral, transient and clean-reference comparisons remove overall gain. Deltas are candidate minus baseline. Active-window loss and waveform error are proxies for content preservation. They cannot certify intelligibility or vocal identity. Noise and clipping findings require corroboration. Other targets may need clean truth for a supported result. Inspect unknowns and conflicts before listening to the exact candidate.

#### Propose and apply a delivery master

Measure a full mix without changing the definition or publishing audio.

```sh
opencut audio master lesson.sequence.ts --request '{"version":1,"settings":{"integratedLufs":-16,"truePeakDbtp":-1}}' --json
```

Use the same request with SDK operation `master`. Optional `audioRate` accepts 44100 or 48000 Hz (default 48000), `audioChannels` accepts 1 or 2 (default 2), and `audioBitrateKbps` accepts integers 32–320 (default 192). Match the export format when evaluating a proposal.

Append one final stage to the complete `audioProcessing.stages` list in the definition or use `audio revise` with the inspected revision ID.

```ts
{ id: 'delivery', type: 'master', scope: { kind: 'mix' },
  settings: { integratedLufs: -16, truePeakDbtp: -1 } }
```

The top-level `proposal` is a complete revision request for `audio revise`. To edit a definition directly, use `master.proposal` as the final stage’s settings to pin `resolved.gainDb`, `resolved.limiterCeilingDbtp` and `resolved.premasterSha256`. Review the outcome before applying either form. A changed premaster fails with `STALE_INPUT`. Omit `resolved` to solve again. Disable the stage with `enabled: false` to restore implicit delivery. Competing explicit delivery or multiple masters produce `DUPLICATE_MASTER`.

| Setting        | Range                        | Default  |
| -------------- | ---------------------------- | -------- |
| integratedLufs | −40 to −8 LUFS               | required |
| truePeakDbtp   | −8 to −0.1 dBTP              | required |
| toleranceLu    | 0.1–2 LU                     | 0.5      |
| maxGainDb      | 0–24 dB absolute adjustment  | 12       |
| maxReductionDb | 0–12 dB linked limiting      | 3        |
| maxLraLossLu   | 0–10 LU allowable range loss | 2        |

With `professionalMix` enabled and its `delivery` omitted, `audio master`, full-mix inspection of an enabled master and mastered WAV rendering use the same professional dialogue processing and music automation as export. The final master replaces implicit preset delivery. Explicit professional delivery conflicts with an enabled master. Professional PCM operations without an active master remain unsupported. WAV rendering and inspection use 48 kHz stereo and 192 kbps AAC verification. Pin settings for that format when using those operations, since a different rate or layout can change the premaster identity.

The full timeline, up to 600 seconds subject to memory and scratch limits, runs through restoration, correction, routing, automation, buses and trim before mastering. A linked limiter uses 5 ms lookahead and 80 ms release. Up to five trials start from the same float PCM. Pinned settings get one trial. Ranges are cropped after processing. Separately encoded ranges can have different peaks and loudness. For a cropped delivery, `audioMix.masterRange` reports the inclusive start and exclusive end in delivery-rate frames, PCM measurements, decoded AAC measurements and codec differences. Both range signals must pass peak and clipping checks. Integrated loudness remains a full-program target so a quiet excerpt retains its original level.

FFmpeg loudnorm input measurements provide BS.1770 integrated loudness and oversampled true peak and EBU R128 loudness range. Inspect `premaster`, `pcm` and `decoded` separately. `codecDelta` subtracts PCM readings from decoded AAC readings. Crest factor is sample peak above RMS, clipping counts samples at or beyond full scale, and headroom is the negative decoded true peak. Missing readings are null, including integrated loudness below the gate or under 400 ms and range under three seconds. Silence receives no gain. Only `met` passes both PCM and decoded loudness tolerance, peak ceiling, clipping and dynamics checks. Review `compromises` for `INFEASIBLE_TARGET` or `UNMEASURABLE`. A proposal can report these outcomes, but compliant delivery fails. Measurements do not establish listening quality.

#### Mix vocals and accompaniment

Add a `vocal-mix` stage to `audioProcessing.stages` in a `.sequence.ts` definition or include it in the complete `stages` list for `opencut audio revise` with `version: 1` and the `expectedRevisionId` from `audio inspect`. Keep any existing separation, restoration and pitch stages in the list. For example, with a clip named `solo` and a track named `band`, use the following stage.

```ts
{
  id: 'balance', type: 'vocal-mix', scope: { kind: 'mix' },
  settings: {
    routes: [
      { id: 'lead', role: 'vocal', input: { kind: 'clip', id: 'solo' },
        offsetSamples: -240, gainDb: -2, pan: 0,
        automation: [{ sample: 0, db: 0 }, { sample: 96000, db: 2 }] },
      { id: 'backing', role: 'accompaniment', input: { kind: 'track', id: 'band' }, gainDb: -4 }
    ],
    ducking: {}, headroomDb: 3
  }
}
```

Use `kind: 'stem'` with each verified manifest stem ID to mix a separation independently. Select both stems on the replacement stage. Put pitch correction on the voice stem once. A track or clip route owns all its selected components. Overlapping ownership, simultaneous automatic mixing, duplicate original and replacement paths, and layouts beyond mono or stereo are rejected. Set `enabled: false` on a route to restore its authored path, or bypass the whole mix stage. To hear the original recording, bypass the replacement and dependent processing as well.

Offsets are signed 48 kHz samples, default zero. Positive values delay audio only. The example advances the lead 5 ms. Route gain and up to 4096 strictly increasing absolute timeline automation keys each accept −96 to +24 dB, default zero. Keys interpolate linearly in dB and hold their endpoints. After the authored envelope and route gain, `effects` accepts up to 12 ordered mix effects including EQ, compression and de-essing. `pan` ranges from −1 left to +1 right, default center, with equal-power mono placement and stereo balance. `busId` overrides the authored bus. Optional `send: { busId: 'space', gainDb: -18 }` feeds a distinct post-fader return at −96 to 0 dB. Declare that audio bus with an active delay or reverb first and no direct inputs. Leave timeline space for tails.

Omit `ducking` to disable it. An empty object uses 6 dB depth (0–36), 80 ms attack (20–2000), 200 ms hold (0–5000) and 400 ms release (50–5000). The detector measures aligned vocal energy in 10 ms windows, so leakage can also trigger attenuation. `headroomDb` requests 0–12 dB, default 3, with downward trim only. Review mono cancellation and headroom warnings before delivery. Full-timeline analysis requires additional PCM passes and temporary storage even for short ranges. The pre-limiter peak estimate does not certify encoded delivery peaks.

#### Denoise speech

Inspect `opencut audio capabilities --json` for `deepfilternet` and `deepfilternet-local`. The embedded model is identified by the SHA-256 of the DeepFilterNet 0.5.6 executable at `OPENCUT_DEEPFILTER`. The authorized Python runtime at `OPENCUT_AUDIO_PYTHON` sets a hard output file limit before starting the executable. All paths must be absolute. Selecting `local` explicitly requires a compatible DeepFilterNet model at `OPENCUT_DEEPFILTER_MODEL`. Discovery hashes the file. Only inference can establish whether an unverified model works. Builtin processing ignores that setting. Neither path downloads a model or substitutes a conventional filter.

Add this entry to `audioProcessing.stages` or the full replacement list in `audio revise`.

```ts
{ id: 'speech-clean', type: 'denoise', scope: { kind: 'clip', id: 'voice-take' },
  settings: { backend: 'deepfilternet', model: 'builtin', strength: 0.35 } }
```

For a separated voice, use `scope: { kind: 'stem', id: voiceId }` after the provider and before clip processing. Select the voice ID from the manifest. Only mono sources with identical channels after timeline mapping are supported. Stereo inference remains unqualified. Strength is the fraction of aligned wet signal from 0 to 1. The default is 0.35 with the built-in model. Zero or `enabled: false` leaves the stage dry without inference. Avoid combining this with professional dialogue AI enhancement. Approved master reuse cannot verify external model identity.

Run `opencut audio inspect lesson.sequence.ts --json` to see planned settings and identities. Run `opencut audio render lesson.sequence.ts --request '{"version":1}' --output clean.wav --json` and repeat with `{"version":1,"bypassStageIds":["speech-clean"]}` and a different WAV name. SDK callers use `runAudioOperation('render', { definition, request, output })`. Inspect `denoise` for application state, model and executable digests, channel count and sample counts. Inspection reports planned lengths and zero compensation before inference. Rendering processes the full clip before range cropping. Each pass uses CPU inference, a padded mono 48 kHz signed 16-bit WAV, a bounded wet WAV and an aligned stereo float intermediate. Allow roughly 12 bytes of scratch per sample plus headers, padding and the final output. The maximum is 600 seconds subject to memory, disk and time limits. DeepFilterNet `-D` compensates delay before blending. The report records the number of frames removed from the padded input and zero additional timeline delay.

`MODEL_MISSING`, `MODEL_INVALID` and `MODEL_INCOMPATIBLE` identify model problems. Check the configured path, model format and digest. `UNSUPPORTED_LAYOUT` requires a mono input. `UNAVAILABLE` indicates missing runtime support. `INFERENCE_FAILED` includes invalid or incomplete inference output. Strong suppression may soften consonants or introduce musical noise. Compare pauses, attacks and fricatives against the dry take before deciding on strength. Read-only room analysis cannot allocate neural render scratch. Use a separate render for that combination.

For synthetic qualification, retain separate clean speech-like and noise tracks. Include voiced harmonics with changing pitch, short high-frequency fricatives, isolated attacks, noise-only pauses and digital silence. Render the same mixture at strengths 0, 0.35 and 1 and with the stage disabled. Compare aligned pause RMS in dBFS, voiced energy relative to the clean track, fricative band energy from 4 to 10 kHz, attack lag in samples and silence peak. Check that intermediate strength follows the aligned linear blend and that both bypass paths preserve dry PCM. Repeat with missing, corrupt and incompatible local models, cancellation and changed model identities. Compare decoded preview and export over matching ranges at clip boundaries and report codec differences separately. These checks do not establish listening quality.

#### Edit local pitch targets

Use a pitch stage with stable curve and point IDs. Keep the authored times in the definition so a revision can be replayed without accumulating rounding errors.

```ts
{ id: 'lead-pitch', type: 'pitch', scope: { kind: 'clip', id: 'voice-take' },
  settings: { target: { mode: 'curves' }, strength: 1, maxShiftCents: 200,
    curves: [{ id: 'phrase', anchor: 'timeline', start: { seconds: 1 },
      end: { seconds: 2 }, unit: 'cents', interpolation: 'linear', rampMs: 10,
      points: [{ id: 'onset', at: { sample: 48000 }, value: -30 },
        { id: 'release', at: { seconds: 1.8 }, value: 40 }] }] } }
```

Each time contains exactly one nonnegative safe integer `sample` or finite nonnegative `seconds`. The clock runs at 48 kHz and ties round up. Timeline coordinates start at project zero. Source coordinates start at asset zero and require the clip's source offset when resolving a trimmed window. Intervals include start and exclude end. Points must increase strictly after rounding, including disabled points. Enabled intervals with active points cannot overlap in the rendered window.

Use `midi` for absolute fractional notes from 0 through 127 or `cents` for offsets from −600 through 600 relative to tracked pitch. `hold` uses the preceding enabled point and `linear` interpolates in the selected unit. The nearest enabled endpoint extends to the interval boundary. One enabled point gives a constant target. No enabled points leaves the interval dry. `rampMs` accepts 0 through 250, defaults to 10 and is capped at half the authored duration. A positive ramp brings the correction to zero at the first and last samples. Zero disables the interval fade and can expose a discontinuity. Curve ramps control local transitions independently of note-mode smoothing. Strength, shift limits, voicing confidence and formant protection still apply. Processing uses the pitch tracker's full input and overlap-add synthesis, so short edits can cost as much as processing the full clip.

Inspect the current revision with `opencut audio inspect lesson.sequence.ts --json`. Supply its digest to `audio revise` with a new output path and a request such as the following, replacing `REVISION_ID` with the digest.

```json
{
  "version": 1,
  "expectedRevisionId": "REVISION_ID",
  "stageId": "lead-pitch",
  "curveEdits": [
    {
      "action": "replace",
      "curveId": "phrase",
      "pointId": "release",
      "value": { "id": "release", "at": { "seconds": 1.8 }, "value": 25 }
    },
    {
      "action": "enable",
      "curveId": "phrase",
      "pointId": "onset",
      "value": false
    }
  ]
}
```

Omit `pointId` to edit a whole curve. `add` and `replace` require complete values with matching IDs. `enable` takes a boolean and `remove` takes no value. Point edits are inserted in clock order. The batch operates on a private copy and the resulting stage list is validated before revision. Keep the original revision for dry comparison. Render reports include resolved timeline coordinates, active intersections and the tracked synthesis controls. Verify source offsets on trimmed material before relying on source-anchored output.

#### Separate a recording and remix its stems

Use `opencut audio separate lesson.sequence.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"domain":"speech","backend":"bandit-v2","authorizeDerived":true,"limits":{"maxMemoryBytes":8589934592}}' --output take-stems --json`. The SDK equivalent is `runAudioOperation('separate', { definition: 'lesson.sequence.ts', request, output: 'take-stems' })`. Include `expectedRevisionId` from inspection to pin a revision. Choose an unused directory name under an existing parent. Separation reads the entire original audio stream, including material outside the edit. The limit is 600 seconds of mono or stereo. CPU inference and checkpoint verification can be expensive. The example allows 8 GiB. Check the reported limits and local resources first.

Use `speech` with `bandit-v2` for dialogue and `singing` with `htdemucs` for musical vocals. These are intended domains. Checkpoint availability alone cannot establish isolation quality. A mismatched pair returns `UNSUPPORTED_DOMAIN`. A missing or incompatible model stops processing. No download or fallback is attempted. The existing `separate-dialogue` command remains independent.

On complete success, keep `manifest.json`, `voice.wav` and `accompaniment.wav` together. The float WAVs follow the decoded source sample rate, length and channel count. Supported rates in Hz are 8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200 and 96000. Other rates are rejected to bound resampling memory. Decoding preserves timestamp gaps relative to the first audio sample. The timeline applies the original audio offset relative to picture once. Copy the returned `manifestId` into a stage like this one, using the manifest path relative to the definition.

```ts
{ id: 'parts', type: 'stems', scope: { kind: 'clip', id: 'voice-take' },
  settings: { manifest: 'take-stems/manifest.json', manifestId: result.manifestId,
    mode: 'both', voiceGainDb: 0, accompanimentGainDb: -3 } }
```

Put this stage first for the clip in `audioProcessing.stages` or the complete `revise` list. The stage replaces the original route once. Overlapping duplicate routes can return `DUPLICATE_ROUTE`. Mode defaults to `both` and also accepts `voice` or `accompaniment`. Each gain defaults to 0 dB and accepts −96 through +24 dB. Positive gains can overload the mix. Put `effect` stages scoped to `{ kind: 'stem', id: result.stems[0].id }` after the provider and before clip processing. Inspect `mapping` for bound IDs and settings. For solo playback use `audio render` with that stem scope and a fresh WAV path. For a comparison with the original use clip scope and `bypassStageIds: ['parts']`. Keep the original definition and sources. Changes to the manifest or WAVs invalidate the binding.

The voice WAV contains the model estimate. Accompaniment contains the original minus that estimate, including any remaining speech, effects or noise. Alignment searches up to 256 source samples in either direction and shifts both channels together only with strong evidence. A null delay leaves the native alignment intact. Reconstruction residual measures summation error in dBFS, with null for exact zero. Leakage estimates describe shared linear energy and can include intentional correlation. Zero or undefined projection yields null. Confidence and presence describe output energy and cannot identify the content reliably. Loss is unknown without independent references.

For synthetic qualification, retain clean voice and backing tracks separately. Compare each solo against both clean tracks on the original sample grid. Measure missing target energy and unwanted component energy by fitting both independent references to each output, then check remaining error, channel polarity, lag and the unity sum separately. Include silence, each component alone, overlap, different stereo placement, splits, bypass, stale files, cancellation and decoded preview/export comparisons. A small summation error alone cannot establish separation quality.

#### Detect and repair clipped peaks

Run `opencut audio clipping lesson.sequence.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"settings":{"sensitivity":0.5,"maxRepairMs":2}}' --json` for read-only detection. SDK callers use `runAudioOperation('clipping', { definition: 'lesson.sequence.ts', request })`. Clip inspection reads the original audio before effects. To inspect a separated part, use `kind: 'stem'` with its verified manifest stem ID.

Add this stage to `audioProcessing.stages` or the full list for `audio revise`.

```ts
{ id: 'repair-peaks', type: 'declip', scope: { kind: 'clip', id: 'voice-take' },
  settings: { sensitivity: 0.5, maxRepairMs: 2 } }
```

Place a stem repair after its provider and before clip processing. Both stem roles are supported. Render with `opencut audio render lesson.sequence.ts --request '{"version":1}' --output repaired.wav --json`. Compare with a fresh output path and `{"version":1,"bypassStageIds":["repair-peaks"]}`. Set `enabled: false` to keep the stage disabled in the definition. Render measurements describe the signal entering the stage, which can differ from dry inspection after upstream processing.

Sensitivity ranges from 0 to 1 and defaults to 0.5. Higher values admit more suspected damage. `maxRepairMs` ranges from 0.1 to 10 milliseconds and defaults to 2. Omit `thresholdDbfs` for automatic positive and negative peak estimation per channel or supply a magnitude in dBFS from −24 to 0. Invalid controls return `INVALID_REQUEST`. Channel indices start at zero. Timeline and source intervals include the first sample and exclude the end, on a 48000 Hz clock. Counts sum across channels. Confidence describes waveform evidence, with no guarantee of recovering the original peak.

The predictor uses intact samples on both sides of short damaged runs. `LONG_DAMAGE`, `INSUFFICIENT_CONTEXT` and `AMBIGUOUS_CLIP` identify spans left unchanged. Flat-topped instruments, resampling and lossy encoding can obscure clipping. Reconstructed peaks can exceed full scale. The stage adds no gain change, limiter, delay or tail. Check headroom separately because downstream mixing and delivery can limit peaks. Normal-speed mono and stereo clips up to 600 seconds are supported subject to resource limits. Each active pass decodes full clip context before cropping and a repaired intermediate costs about eight bytes per timeline sample plus its WAV header.

For synthetic qualification, retain a clean float waveform and independently clamp positive and negative peaks at known levels. Include isolated and consecutive damaged samples, long runs, cuts through peaks, a clean square wave and stereo with one untouched channel. Compare squared error inside known recoverable spans and harmonic distortion over whole cycles against the clean reference. Check unchanged samples outside repairs, channel order, sample count, zero lag, unresolved reasons and bypass. Compare full and cropped renders and decoded preview and export at the same offsets, accounting separately for codec differences.

#### Room restoration

Run `opencut audio room lesson.sequence.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"echo":{"minDelayMs":30,"maxDelayMs":500},"dereverb":{"strength":0.3}}' --json` to measure the current audio without writing a file. The SDK accepts the same request through `runAudioOperation('room', { definition, request })`.

Add either or both entries to `audioProcessing.stages` in the intended order.

```ts
{ id: 'reflection', type: 'echo-reduction', scope: { kind: 'clip', id: 'voice-take' }, settings: { strength: 0.4, minDelayMs: 30, maxDelayMs: 500 } },
{ id: 'room-tail', type: 'dereverb', scope: { kind: 'clip', id: 'voice-take' }, settings: { strength: 0.3 } }
```

Strength ranges from 0 to 1. The defaults are 0.4 for echo and 0.3 for diffuse decay. Zero strength or `enabled: false` bypasses each stage independently. Delay limits default to 30 and 500 milliseconds. Each must be between 10 and 1000 milliseconds and the maximum must exceed the minimum. Invalid requests return `INVALID_REQUEST` with a field path. Existing professional mix dereverb and noise controls retain their original behavior.

Echo analysis searches for one dominant delayed copy using channel-linked, pre-emphasized autocorrelation over at most six windows. A finite inverse applies four bounded cancellation taps. Strong competing peaks, periodic sounds and insufficient evidence can prevent cancellation. Diffuse analysis looks for decaying energy after isolated attacks, protects the first 50 milliseconds after each detected peak and applies smoothly varying linked gains to complementary frequency bands. The symmetric filter compensates its one-sample delay. Sustained notes and overlapping attacks can conceal room decay. Confidence is an estimate from the signal, with 0.45 as the intervention threshold. Low confidence leaves the signal unchanged and returns `LOW_CONFIDENCE`. Repeated material can produce `AMBIGUOUS_REPEAT`.

Use `opencut audio render lesson.sequence.ts --request '{"version":1}' --output restored.wav --json` for a new 48 kHz stereo float WAV. Use a different output path with `"audition":"dry"` or `"bypassStageIds":["reflection"]` for comparison. The SDK operation is `render`. Clip processing uses full clip context before cropping the requested timeline range. Reports describe the analyzed interval in samples, estimated delays in milliseconds, normalized delayed correlation, late-to-early energy in dB, confidence, application state, reason and limitations. Read-only analysis leaves output measurements null. Render measurements use the actual stage output. Missing estimates remain null.

Room PCM operations accept mono and stereo sources, with the existing stereo timeline mapping. Other layouts return `UNSUPPORTED_LAYOUT`. A registered stem provider is required for stem scopes. Standalone room PCM operations reject active professional mastering and automatic music matching. The ordinary timeline renderer retains its existing mastering path. Processing is bounded to 600 seconds, available PCM memory and a 120000-byte filter graph. Each active stage needs an input decode and render reporting requires an additional decode for applied stages. Analysis uses no persistent PCM cache. Outputs require a new path and are linked only after source revalidation.

Qualification should measure delayed correlation, late-to-early energy, aligned direct-signal error, attack retention, interchannel phase and duration against synthetic known sources. Include bypass, steady noise, dry audio, periodic notes and ranges crossing decays. Compare decoded preview and export for the same revision and range. No listening or release approval follows from these measurements.

#### Inspect and tune an isolated vocal

Run `opencut audio pitch lesson.sequence.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"tuningHz":440,"hopMs":10}' --json` or call `runAudioOperation('pitch', { definition: 'lesson.sequence.ts', request })`. Select a normal-speed mono or stereo clip or a verified voice stem. Analysis decodes the full item before effects, up to 600 seconds within the memory budget. Shorter hops cost more. Frames use half-open timeline sample ranges at 48 kHz. `hopMs` accepts integers 5–50 and defaults to 10. `tuningHz` sets MIDI 69 to 400–480 Hz and defaults to 440. Read `voiced`, `confidence`, `f0Hz`, `midi` and `deviationCents` together. Unvoiced pitch fields are null. Deviation uses the nearest integer MIDI note, with ties going down.

Add this stage to the `audioProcessing` stage list in a definition or include it with the retained stages in `audio revise` using the inspected revision ID and a fresh output path.

```ts
{ id: 'tune', type: 'pitch', scope: { kind: 'clip', id: 'voice-take' },
  settings: { target: { mode: 'notes', notes: [60, 62, 64] }, tuningHz: 440,
    strength: 0.6, transitionMs: 80, preserveFormants: true, maxShiftCents: 200 } }
```

Use unique integer notes 0–127 or replace the target with `{ mode: 'scale', root: 0, scale: 'major' }`. Roots run from C at 0 through B at 11. Scales are `major`, natural `minor` or `chromatic`. Empty or conflicting targets are invalid. The nearest allowed note wins, with ties going down. The example shows the defaults for all optional controls. Strength runs from 0 to 1. Transition time (0–500 ms) smooths the correction, with zero responding immediately. Use partial strength and slower transitions to retain vibrato. The shift ceiling accepts 1–600 cents. One semitone is 100 cents.

Render the revision with `audio render` and inspect `pitchReports` for confidence, target MIDI, requested and applied shifts in cents and formant protection. Compare with `"bypassStageIds":["tune"]` in a separate render. Disabling the stage or setting strength to zero keeps the dry signal. The local processor overlaps whole vocal cycles on a shared stereo clock. Keeping their original width protects vowel resonances while changing cycle spacing. Turning protection off resamples each cycle. This approach needs no external pitch processor and keeps the same sample count. `LOW_CONFIDENCE` and `POLYPHONIC_INPUT` flag unreliable regions left dry. A single tracker can still mistake a chord for one voice. `SHIFT_LIMIT` indicates a capped correction. `FORMANT_LIMIT` warns of possible vowel changes. Sparse harmonics, rapid glides and large shifts can reduce accuracy. Check consonants and note boundaries before accepting a revision.

#### Propose and audition conservative enhancement

Run `opencut audio enhance lesson.sequence.ts --request '{"version":1,"scope":{"kind":"clip","id":"voice-take"},"strength":0.35}' --json`. The SDK uses `runAudioOperation('enhance', { definition: 'lesson.sequence.ts', request })`. Select one explicitly named clip or a verified stem. Analysis reads the original clip or isolated stem before effects. Optional timeline bounds select evidence within that item. Proposed stages apply to the whole item, so split first for a local edit. Review the rest of the item before applying a proposal based on an excerpt.

Strength runs from 0 to 1 and defaults to 0.35. Zero requests no additions. Restrict suggestions with `allowedStages`, a list drawn from `declip`, `echo-reduction`, `dereverb`, `denoise`, `stems`, `tone` and `level`. Omit `isolation` unless separation is intended. For example, `"isolation":{"domain":"speech","backend":"bandit-v2"}` asks about dialogue separation. Use `singing` with `htdemucs` for vocals. Enhancement never creates these files. Review `requiredAssets` before separately authorizing `audio separate` with `authorizeDerived:true` and a new directory. Bind its verified manifest as described above and analyze the resulting voice stem again.

Review `decision`, `steps`, `skipped` and warnings. For `propose`, copy both fields of `proposal` into a request with `version:1` and `dryRun:true`. The stages are the entire replacement list. Validate with `opencut audio revise lesson.sequence.ts --request change.json --json`. Remove `dryRun` and add `--output lesson-v2.sequence.ts` to save a new revision. Keep the original for `unchanged` or `abstain`.

Render both passes from the same revision with identical scope and timeline
bounds. Use a new file for each pass.

```sh
opencut audio render lesson-v2.sequence.ts --request '{"version":1,"audition":"dry"}' --output dry.wav --json
opencut audio render lesson-v2.sequence.ts --request '{"version":1,"audition":"processed"}' --output wet.wav --json
```

Dry bypasses the added processing list and keeps original clip effects.
For one change at a time use `bypassStageIds` with IDs from the proposal.
In [Export Review](PRODUCT.md#compare-versions-and-mixes-offline), load both
WAVs with the same start time as the video. Loop a line with a quiet gap
and switch **Audio** between the two passes. Listen for clipped consonants,
abrupt tails and changes in background noise. Switch back to **Final exported
mix** to check the line against the music. Check reported applied IDs and
peak headroom separately.

```ts
{ id: 'bass-cut', type: 'tone', scope: { kind: 'clip', id: 'voice-take' },
  settings: { bands: [{ type: 'eq', shape: 'low-shelf', frequency: 100, db: -1.5, q: 0.7 }] } },
{ id: 'steady', type: 'level', scope: { kind: 'clip', id: 'voice-take' },
  settings: { targetLufs: -23, maxGainDb: 6, automation: [{ sample: 0, db: 0 }, { sample: 48000, db: -2 }] } }
```

Tone applies 1–12 existing EQ bands in order. Each accepts 20–20000 Hz, −18 to +18 dB and Q 0.1–30 (default 1). Shape defaults to `bell` and also accepts `low-shelf` and `high-shelf`. Level targets −40 to −12 LUFS (default −23) with a gain bound of 0–12 dB (default 6). Zero bound bypasses level. Optional automation accepts 1–128 strictly increasing absolute timeline sample positions at 48 kHz with corrections from −12 to +12 dB. Values interpolate linearly in dB and hold at either end. These are working levels before downstream fades, routing and mastering. Check delivery separately.

Level measures the incoming signal after preceding effects using 400 ms K-weighted windows with a 100 ms step. It bounds the target correction first, adds the interpolated automation and bounds the combined gain again. Positive gain also respects the measured sample peak with 1 dB of headroom. This does not guarantee a delivery true peak. Silence and material without a usable loudness estimate pass through unchanged.

Automatic leveling requires sustained differences across at least two groups of active blocks. Groups cover at least 400 ms and grow for long clips to keep the curve within 128 keys. Sparse groups receive a downward offset at their key to prevent a positive base correction there. Interpolation can still raise background sound between keys. Speech, bass and noise estimates are heuristics. Review the proposed curve and compare pauses before saving a revision. A selected analysis range informs whole-clip or whole-stem stages. Automation uses absolute timeline positions and holds its first and last values beyond the keys.

Enhancement analyzes normal-speed material up to 600 seconds. DeepFilterNet requires mono input. The read-only proposal estimates processing time and scratch bytes per step without running neural inference. Actual costs depend on the local processor and material. An active professional master or unresolved music loudness matching prevents standalone PCM audition. Use the existing timeline preview and export paths for those mixes.

#### Inspect a range

Pass `--request` a JSON file or an inline JSON object. Audio command requests and parameters are limited to 1 MiB each. Inspection lists active stage IDs in `processingOrder` and disabled IDs in `bypassedStageIds`. The default scope is the whole mix. For example, `{"version":1,"scope":{"kind":"clip","id":"voice-take","startSample":48000,"endSample":96000}}` selects the second second of the timeline. Clip and bus scopes require an ID. Stem scopes require a registered stem provider. Sample positions are nonnegative safe integers at 48000 Hz. Start is included and end is excluded. Frame conversion rounds to the nearest sample with ties upward. Inspection retains full-project context and reports the native clip windows, retiming, gain, fades, effects and bus routing. Tail lengths that have not been measured are null. Source files are hashed before the report is returned and checked again for changes.

Optional positive integer limits default to `{"maxTimeMs":600000,"maxTempBytes":2147483648,"maxMemoryBytes":1073741824,"maxThreads":1}`. Discovery runs probes sequentially. The native render budget accounts for registered child processes. These controls do not establish a hard memory ceiling for the Node process or a thread ceiling inside every external executable. No persistent audio analysis cache is written by inspection.

#### Author and revise

Add the following property to the example definition to append an EQ stage after the existing clip effects. The clip needs an explicit stable ID.

```ts
audioProcessing: {
  version: 1,
  stages: [{
    id: 'speech-presence',
    type: 'effect',
    scope: { kind: 'clip', id: 'voice-take' },
    settings: { type: 'eq', frequency: 2500, db: 1, q: 1 },
  }],
},
```

Stage IDs must be unique. `enabled` defaults to true. Set it to false to bypass the stage. Existing effects also accept an optional ID. The combined active additions and authored chain must fit the existing 12-effect limit. Effect controls and ranges follow the effect-chain reference below. This foundation supports whole-clip stages only. The compiled clip passes through the existing preview and export graph.

Read `revisionId` from inspection. Save a request containing `version: 1`, `expectedRevisionId` set to that digest, and `stages` containing the complete replacement list. Set `dryRun: true` to validate without writing. Run `opencut audio revise lesson.sequence.ts --request change.json --json`. To save, omit `dryRun` and add `--output lesson-v2.sequence.ts`. The output must be a new sibling file. The saved definition contains the evaluated composition. Keep the original script for parameterized authoring. An empty list removes the added stages. Existing clip effects remain intact. Revision of recipe-backed definitions is currently unsupported.

The equivalent timeline edit file contains `{"operations":[{"operation":"audio-processing","expectedRevisionId":"REPLACE_WITH_INSPECTED_SHA256","stages":[]}]}`. Use `opencut timeline patch lesson.sequence.ts --edit edit.json --dry-run --json` or replace `--dry-run` with `--output lesson-v2.sequence.ts`.

Results include the operation, status, revision, scope, sources, stages, backends, measurements, warnings, diagnostics, outputs and usage. A noncomplete result exits nonzero. Check diagnostic paths for invalid requests, unsupported operations, missing assets, stale input, collisions, resource exhaustion, cancellation and processing failures. Reinspect a saved revision before reuse. Automated inspection does not establish decoded preview/export equivalence or release approval.

For manual control, start with [effect chains](#effect-chains) or
[measure and compare mixes](#measure-and-revise). Both work without a preset.
For automatic speech cleanup, music ducking and delivery normalization,
enable the mixer by adding `professionalMix` to a `.sequence.ts` definition. Assign `audioRole: 'dialogue'` to spoken tracks and `audioRole: 'music'` to music tracks. Audio and video tracks both support roles. Unassigned tracks and tracks marked `other` retain their original mix routing. Authored mute, gain, fades, effects and playback speed still apply.

**Natural Cinematic Dialogue** uses lighter cleanup and dynamics processing suitable for interviews and narrative work. **Clear Professional Voiceover** uses stronger cleanup, presence, consistency and music ducking.

### Definition

Save this example as `lesson.sequence.ts` beside `voice.wav` (at least 7 seconds)
and `music.flac` (at least 10 seconds). The commands below use these names.

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: { width: 1920, height: 1080, frameRate: 30, durationFrames: 300 },
  assets: {
    spoken: { path: 'voice.wav', kind: 'audio' },
    score: { path: 'music.flac', kind: 'audio' },
  },
  tracks: [
    {
      id: 'speech',
      type: 'audio',
      audioRole: 'dialogue',
      clips: [{ id: 'voice-take', asset: 'spoken', at: 30, sourceOut: 210 }],
    },
    {
      id: 'music',
      type: 'audio',
      audioRole: 'music',
      volume: 0.5,
      clips: [{ asset: 'score', at: 0, sourceOut: 300 }],
    },
  ],
  professionalMix: {
    preset: 'natural-cinematic',
    cleanup: 0.45,
    clarity: 0.35,
    ducking: { depthDb: 12, attackMs: 180, holdMs: 300, releaseMs: 700 },
    delivery: { preset: 'broadcast' },
  },
});
```

### Advanced settings

| Field                                         | Behavior                                                                                                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preset`, `enabled`                           | Choose `natural-cinematic` or `clear-voiceover`. Use `enabled: false` to bypass the mixer and delivery processing.                                                                                                                                            |
| `cleanup`, `warmth`, `clarity`, `consistency` | Intensities from 0 to 1. Cleanup adapts spectral reduction to estimated floor and applies gentle downward expansion. The leveling intensity scales gain corrections in detected phrases.                                                                      |
| `highPassHz`, `eq`, `deEsser`                 | High-pass cutoff in Hz (0–250, 0 disables it), up to eight parametric EQ bands (`frequency`, `q`, `db`), and de-essing intensity (0–1).                                                                                                                       |
| `compressor`                                  | Set `thresholdDb`, `ratio`, `attackMs`, `releaseMs`. A ratio of 1 bypasses compression. Limiting and delivery headroom remain active.                                                                                                                         |
| `dialogueLufs`, `matching`                    | Set the internal phrase target or let the preset choose. `matching.amount` (0–1) scales tonal matching. Set `matching.referenceClip` to the ID of an audible dialogue clip to use its tone and inform the default leveling target.                            |
| `crossfadeMs`                                 | Range 0–250 ms. Adjacent same-track dialogue clips use available source handles for equal-power overlap. OpenCut keeps the incoming dialogue in sync with its picture. When handles are unavailable it uses short edge fades. Authored fades take precedence. |
| `ducking`                                     | `depthDb` (0–36), `attackMs` (20–2000), `holdMs` (0–5000) and `releaseMs` (50–5000). The music bus starts fading ahead of detected speech and stays down through short pauses.                                                                                |
| `ai`, `dereverb`                              | `ai: 'deepfilternet'` selects local speech enhancement in place of spectral noise reduction. `dereverb` (0–1) attenuates low-level tails and can reduce light room sound. Strong reflections overlapping speech may remain.                                   |
| `delivery`                                    | Choose a delivery preset and optionally override `integratedLufs` (−40 to −8), `truePeakDbtp` (−8 to −0.1) and `loudnessRange` (1–50 LU).                                                                                                                     |
| `automation`                                  | Save or edit the generated `dialogue` and `music` curves.                                                                                                                                                                                                     |

Detection uses short K-weighted energy windows on tracks assigned to dialogue.
A brief phrase that rises clearly above steady room tone can trigger ducking
even when most of the clip is quiet. Overlapping speech from multiple dialogue
tracks contributes to the shared music curve. For whispers or other sounds near
the estimated noise floor, fine-tune the generated curves or author them directly.

The mixer reports `automation.dialogue` by clip ID and `automation.music` for the
whole music bus. Each point is `{ sample, db }` on a 48 kHz clock. Dialogue
samples are relative to the clip’s authored timeline start. Music samples are
relative to the start of the project. Keys interpolate in dB and hold the
closest value outside the key range. Supply a curve to replace automatic
analysis for that clip or bus. Supply `[]` to disable that curve. Omit the entry
to regenerate it. The mixer combines these curves with the original fades and
gain keys.

To reuse the generated curves, copy the report’s `automation` object into
`professionalMix.automation` in the definition or `mix.automation` in a mix
settings file.

### Delivery and inspection

| Delivery  | Integrated target | True-peak ceiling | Loudness range target |
| --------- | ----------------: | ----------------: | --------------------: |
| Web       |          −16 LUFS |         −1.5 dBTP |                 12 LU |
| Broadcast |          −23 LUFS |           −1 dBTP |                 15 LU |
| Film      |          −24 LUFS |           −2 dBTP |                 20 LU |

OpenCut measures integrated loudness, loudness range and true peak, applies gain or second-pass dynamic normalization as needed, then checks true peak on decoded AAC. The render report contains the measured input and output, targets, normalization mode and any loudness deviations. Very short or silent mixes may lack a measurable integrated value. The peak ceiling takes precedence when the configured goals compete. Composition and delivery use the same full timeline in preview and export. A range preview trims the normalized audio to the requested interval. AAC output supports mono or stereo, 44.1 or 48 kHz, using FFmpeg’s normal channel conversion for other input layouts.

```sh
opencut mix analyze lesson.sequence.ts --json
opencut render lesson.sequence.ts --output lesson.mp4 --json
opencut render lesson.sequence.ts --output comparison.mp4 --mix-comparison before
opencut preview clip lesson.sequence.ts --from 30 --to 150 --output preview.mp4
opencut render lesson.sequence.ts --output revision.mp4 --mix-settings mix.json
```

`mix analyze` measures audio and generates automation without composing or encoding picture. A mix-enabled `render --json` includes the audio report under `audioMix`. `--mix-settings` accepts `{ "mix": { "preset": "natural-cinematic" }, "roles": { "speech": "dialogue" } }`. Set `mix` to `null` to render through the standard audio path. The settings file does not change the source definition. With Professional Dialogue Mix enabled, `--mix-comparison before` bypasses automatic dialogue processing and ducking while keeping authored clip and bus effects. OpenCut tries to match the processed loudness within the delivery peak ceiling. The same controls apply to `preview --watch` and `preview clip`.

```ts
import {
  analyzeVideoMix,
  compileVideo,
  renderCompiledVideo,
} from '@opencut/sdk';

const video = await compileVideo('lesson.sequence.ts');
const report = await analyzeVideoMix(video);
const rendered = await renderCompiledVideo(video, 'lesson.mp4');
console.log(report.automation, rendered.audioMix?.output);
```

Pass `audioMixEdit` to `compileVideo` or `renderVideo` for the same JSON override. Set `audioComparison: 'before'` on analysis, render or clip preview for A/B playback.

Once the mix is approved, use `--audio-from approved.mp4` with the original
mix settings to verify and reuse its AAC. If the packet comparison fails,
check the selected music, gain, processing and original AAC bitrate. A
different encoder version can also change the packets.

Use `--audio-from approved.mp4 --audio-copy` only if the file itself is
the approved soundtrack. This discards timeline mix changes for delivery.
Omit mix controls and `--audio-bitrate`. Verify `audioReuse.content.passed`
and `audioReuse.timing.passed` in the delivery report, then listen across
changed cuts. [Copy an approved audio mix](PRODUCT.md#copy-an-approved-audio-mix)

For a delivery that intentionally changes the mix, use `verify export
--audio-checks` on the finished MP4. Choose the check that matches the brief.

- `silence` limits the peak in every channel during a planned pause.
- `level` checks the loudest sample across channels. Use short ranges to
  catch missing sound or peaks at the delivery ceiling. Music alone can
  satisfy the minimum even when dialogue is missing.
- `match` checks a specific passage against a reference and measures its
  timing offset. Use this for a line that must land on a cut.

See [decoded audio checks](PRODUCT.md#decoded-audio-checks) for a manifest and thresholds.

### Local enhancement and caching

The two presets require only OpenCut’s existing FFmpeg installation. To enable [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet), install its native `deep-filter` executable separately. OpenCut uses it on local 48 kHz audio with compensation for its model delay. The executable can be on PATH or set via the absolute `OPENCUT_DEEPFILTER` path. Set `OPENCUT_DEEPFILTER_MODEL` to use a compatible local model archive when the executable lacks a built-in model or when choosing a different one. The mixer runs without network access. An explicitly selected backend that cannot run produces an error so the same settings do not silently render with a different backend.

OpenCut reuses analyzed clip profiles within a process. For persistent AI-enhanced stems, pass `--mix-cache <directory>` to CLI commands or `audioMixCacheDirectory` to SDK analysis, render and video preview. Cached stems contain processed audio. Keep the cache private when working with private recordings and remove it when it is no longer needed.

### Centered mono dialogue

Set `channelMode: 'mono-center'` on the audio or video track carrying the
dialogue. The mix averages left and right and places the result in both
output channels. Mono sources stay centered. Leave the music and effects
tracks on the default `source` mode to preserve their stereo image.

Render or preview with `--mix-comparison before` to audition the source
channels, or `--mix-comparison after` to hear centered dialogue. When
Professional Dialogue Mix is enabled, the existing loudness-matched
comparison also includes its other processing. The render and clip preview
reports show the configured tracks, comparison selection and final channel
count in `audioChannelRouting`.
An export can carry stereo AAC with the dialogue centered inside it.
For stereo inputs, OpenCut checks up to six seconds at each clip's in point
and flags a loss of at least 15 dB from left/right cancellation.

### Compare music candidates

Choose two to eight candidates. Give each its own `audio` track with a
stable `id` and `audioRole: 'music'`. Author each track's placement, source
trim, volume, and fades independently. Keep the candidate clips within the
edit duration. OpenCut plays the selected candidate alongside the tracks
outside the comparison. Add a comparison to the definition using the track
IDs.

```ts
musicComparison: {
  selected: 'bright-bed',
  matchLoudness: true,
  candidates: [
    { trackId: 'bright-bed', ducking: { depthDb: 11 } },
    { trackId: 'soft-bed', ducking: { depthDb: 8 }, previouslyUsedIn: ['Spring delivery'] },
  ],
},
```

When Professional Dialogue Mix is active, any `ducking` fields specified for
the candidate override the corresponding base settings during rendering.
Explicit authored music automation takes precedence. Final mastering uses the
selected mix and may adjust the overall output level.

On the CLI, use `--music-candidate soft-bed --music-loudness matched` with
`preview clip`, `preview --watch` or `render`. Select `authored` to compare
the original gains. The JSON render report records the selection, sources
and available provenance in `musicComparison`. With matching enabled,
`musicLoudness` reports the target, applied gain and candidate measurements.
Repeated sources are flagged inside the current edit. The optional
`previouslyUsedIn` field records known earlier deliveries in the report.

### Shared track effects

Use a shared limiter when two voices sound fine individually but peak
too high together. This works with or without `professionalMix`. Define
the bus once, then put `audioBus` alongside `clips` on both tracks.
Save this example beside `host.wav` and `guest.wav`, each at least two
seconds long. The explicit canvas duration gives this audio-only example
a two-second black picture.

```ts
import { defineVideo } from '@opencut/sdk';

const audioBus = {
  id: 'voices',
  effects: [{ type: 'limiter' as const, ceiling: -6 }],
};

const tracks = ['host', 'guest'].map((speaker) => ({
  id: speaker + '-track',
  type: 'audio' as const,
  audioRole: 'dialogue' as const,
  audioBus,
  clips: [{ id: speaker + '-take', asset: speaker, at: 0, sourceOut: 48 }],
}));

export default defineVideo({
  canvas: { width: 640, height: 360, frameRate: 24, durationFrames: 48 },
  assets: {
    host: { kind: 'audio', path: 'host.wav' },
    guest: { kind: 'audio', path: 'guest.wav' },
  },
  tracks,
});
```

With a bus ceiling of −6 dB,
the limiter responds to both voices together. Putting a limiter on each
clip instead leaves the sum free to exceed that ceiling.

All members must agree on audio role and the same ordered chain of one
to twelve clip-compatible effects. Clip processing, timing and track gain
happen first. OpenCut sums the members without normalization and runs the
chain once, before music automation and final output processing. Each
`placeSequence` instance scopes its own buses. Route tracks to one bus
only. Check the combined output when setting the threshold.

Revision comparisons flag the entire audio mix when an audible bus input
or its effects change. This covers reverb after a clip ends and filters that
carry state across clips. Ordinary edits outside the bus keep their local
change ranges.

### Effect chains

A clip or a shared `audioBus` can run up to 12 effects in array order.
Set `enabled: false` on any one to bypass it without losing settings.
For example, replace the `voice-take` clip in the [lesson definition](#definition)
with this one.

```ts
{
  id: 'voice-take', asset: 'spoken', at: 30, sourceOut: 210,
  effects: [
    { type: 'noise-reduction', floorDb: -55, reductionDb: 6, adaptive: false },
    { type: 'eq', frequency: 2800, q: 1.1, db: 2 },
    { type: 'de-esser', amount: 0.25 },
    { type: 'compressor', threshold: -21, ratio: 2.5, attackMs: 12, releaseMs: 110, makeupDb: 2 },
    { type: 'limiter', ceiling: -2 },
  ],
}
```

To apply only your own chain, omit `professionalMix`. For delivery
normalization alone, keep all roles unassigned and set
`professionalMix: { preset: 'natural-cinematic', delivery: { preset: 'web' } }`.
Dialogue tracks with the preset also receive automatic processing.
Listen for excess noise reduction or compression if combining the two.
Mastering measures the complete mix after the chains, so moving a limiter
earlier cannot guarantee the final AAC true peak.

| Effect            | Required controls                       | Optional controls and defaults                                                                                                                                |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eq`              | `frequency` 20–20000 Hz, `db` −18 to 18 | `shape` defaults to `bell`, also `low-shelf` or `high-shelf`. `q` 0.1–30 defaults to 1. Higher Q narrows a bell. Repeat for more bands.                       |
| `compressor`      | `threshold` −50 to −1 dB, `ratio` 1–20  | `attackMs` 0.01–2000 (5), `releaseMs` 0.01–9000 (100), `makeupDb` 0–24 (0), `detection` defaults to `rms` or choose `peak`.                                   |
| `limiter`         | `ceiling` −20 to −1 dBFS                | `attackMs` 0.1–80 (5), `releaseMs` 1–8000 (50). Lookahead is compensated.                                                                                     |
| `de-esser`        | `amount` 0–1                            | `maximum` and `frequency` are FFmpeg controls normalized to 0–1, both default to 0.5.                                                                         |
| `noise-reduction` | `reductionDb` 0.01–40                   | `floorDb` −80 to −20 (−50), `adaptive` defaults to true. Set false for a measured steady floor.                                                               |
| `delay`           | integer `timeMs` 1–2000, `mix` 0–1      | Integer `repeats` 1–5 (1). Each repeat scales the previous echo by `feedback` 0–1 (0.5). Dry signal stays at unity.                                           |
| `reverb`          | `mix` 0–0.5                             | Integer `decayMs` 100–4000 selects convolution with a reproducible, damped noise response and 12 ms pre-delay. Omit for the original three early reflections. |

#### Bypass and split clips

Set `enabled: false` on an **effect** to skip just that step. Omit the flag
or set it to `true` to hear it again. Setting `professionalMix.enabled` to
`false` instead turns off automatic mixing and delivery normalization.
Your clip and bus effects still run.

When you split a continuous take, adding a bypassed EQ to one side keeps
the tempo filter and compressor running across the cut. This applies when
the source, timing, speed, routing and active chain otherwise stay the same.
Enabling that EQ on just one side changes the active chain. Preview across
the cut to check the transition.

#### Delay and reverb tails

`repeats` counts echoes, including the first. With `timeMs: 200`, `mix: 0.5`,
`repeats: 3` and `feedback: 0.5`, the echoes arrive at 200, 400 and 600 ms
at 50%, 25% and 12.5% of the input amplitude. Set `feedback: 0` for just
the first echo, even with more repeats configured. Set `mix: 0` for no echo.

Clip effects run after speed changes and before gain and fades.
Put delay or reverb on the bus for tails past clip ends. Leave room in
the canvas for the tail. For example, use
`audioBus: { id: 'room', effects: [{ type: 'delay', timeMs: 180, mix: 0.15, repeats: 2 }, { type: 'reverb', mix: 0.1, decayMs: 800 }] }`.
Range preview processes earlier audio before trimming, preserving filter history.

#### Measure and revise

Save the [patch below](#chainjson) beside `lesson.sequence.ts`. Run these
commands in that directory. The dry run checks the edit before you save
a new definition. Both previews cover the same four seconds.

```sh
opencut mix inspect lesson.sequence.ts --json
opencut timeline patch lesson.sequence.ts --edit chain.json --dry-run --json
opencut timeline patch lesson.sequence.ts --edit chain.json --output revised.sequence.ts --json
opencut mix inspect revised.sequence.ts --json
opencut preview clip lesson.sequence.ts --from 30 --to 150 --output original.mp4
opencut preview clip revised.sequence.ts --from 30 --to 150 --output revised.mp4
```

##### chain.json

`audio-effects` replaces the entire chain on the clip with the given ID.
Include every effect you want to keep, in playback order. Use `[]` to
clear the clip’s effects.
For an existing shared bus use `bus-effects`, its bus ID and a nonempty
chain. The patch updates all members together.

```json
{
  "operations": [
    {
      "operation": "audio-effects",
      "id": "voice-take",
      "effects": [
        { "type": "eq", "shape": "low-shelf", "frequency": 150, "db": -2 },
        { "type": "compressor", "threshold": -20, "ratio": 2 }
      ]
    }
  ]
}
```

##### Read the inspection report

`mix inspect` encodes the timeline audio and measures the decoded AAC.
Use the same `--audio-rate`, `--audio-channels` and `--audio-bitrate` as
the intended export. The report covers the entire timeline, including
silence outside the preview range.

| JSON field                  | What it measures                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `integratedLufs`            | Overall perceived loudness in LUFS. Compare this with the delivery target.                       |
| `loudnessRange`             | Variation in loudness over time, in LU.                                                          |
| `truePeakDbtp`              | Estimated peak between samples, in dBTP. Check this against the delivery ceiling.                |
| `samplePeakDbfs`, `rmsDbfs` | Highest sample level and root mean square level, in dBFS.                                        |
| `crestFactorDb`             | Sample peak minus RMS, in dB. A smaller value can indicate reduced transients.                   |
| `spectrum`                  | Ten overlapping octave bands from 31.25 Hz to 16 kHz. Each entry gives `centerHz` and `rmsDbfs`. |

OpenCut measures channel energy before combining channels so opposite-polarity
signals remain visible in the spectrum.
Silent levels can be null. Loudness range can read zero on short excerpts.
Use level-matched listening to check speech clarity, pumping and room tails.
`--mix-comparison before` retains authored effects, so compare separate
definitions to audition changes to the chain itself.

#### Processing and resource costs

OpenCut uses the existing [FFmpeg filters](https://ffmpeg.org/ffmpeg-filters.html)
and 48 kHz floating-point graph in preview and delivery. This avoids a
second engine, plugin discovery and platform-specific plugin state.
Use the same FFmpeg build for repeatable comparisons. Reduced builds must
include the selected filters, including `afir` with `irnorm` for convolution.
Check [FFmpeg licensing](https://ffmpeg.org/legal.html) for the distribution
you use. No new binaries, trained models or impulse files ship with these effects.

Chains stream without a separate file per effect. Long convolution responses
cost more CPU and memory. Inspection encodes temporary audio without picture
and measures it in two decoding passes. Mastering can also stage multiple
float WAVs (about 23 MB per stereo minute each at 48 kHz). Temporary files
are removed after processing. An explicit mix cache persists separately.
Keep model-based restoration in the source-bound analysis stage, where
model versions and input settings can key cached results. Export automated
mix decisions as ordinary chains or editable gain curves.

## Audio candidate selection

The internal `selectVerifiedAudio` function ranks freshly verified comparison evidence. It is read-only. A selected revision carries its definition, revision identity, ordered stages, sources and backends. Every outcome has `releaseApproved: false`. Listening and release decisions remain with the operator.

### Evidence and constraints

Supply one unchanged baseline and up to 16 candidate revisions. The comparison adapter must verify source and revision identities, render provenance, sample range, layout, timing and current comparison identity before constructing entries. The internal function accepts trusted entries only. It does not authenticate serialized comparison reports.

Use loudness-controlled evidence for comparative quality and absolute evidence for delivery constraints. Supply each candidate's uncertainty as the combined uncertainty of its measured difference from the baseline, in the metric's native unit. A baseline compared with itself has zero difference and zero propagated uncertainty. Omit a measure when its uncertainty cannot be established. Never convert unavailable evidence to zero.

Reference targets require an authorized, applicable reference with adequate coverage. Omit the target when material mismatch or low confidence prevents a meaningful comparison. Missing priority evidence excludes a candidate. Missing essential baseline evidence causes abstention. Invalid evaluations and incomparable revisions are excluded before scoring.

Hard constraints use inclusive `lte`, `gte` or `eq` bounds and matching absolute metric units. Contradictory bounds fail with `CONSTRAINT_CONFLICT`. Missing constraint evidence is a rejection. A measured baseline that fails a hard constraint can still provide a comparison anchor, but cannot win.

### Priority metrics

The [ranking implementation](../packages/core/src/audio-ranking.ts) defines each metric’s unit, direction, normalization span and treatment of uncertainty. The spans scale the score. Audibility and vocal preservation require listening evidence.

### CLI and SDK replay

Run `opencut audio select project.sequence.ts --request selection.json --json` or call `runAudioOperation('select', { definition, request })` with the same request. Set `version` to 1, `comparison` to the complete JSON result from `audio compare`, and `priorities` to an array such as `[{"metric":"clippedSamples","weight":3},{"metric":"waveformResidual","weight":1}]`. Use the same scope, definition parameters and baseline revision. Optional `constraints` add to the original comparison bounds. The combined limit is 64 distinct constraints. Set `minimumImprovement` to change the default threshold.

Selection repeats comparison, including independent renders and asset checks, within the original comparison limits. Allow at least those limits in the selection request. Keep all authorized inputs available. A changed identity or evidence report produces `STALE_INPUT`. Selection writes no revision or media output. Use `selectedRevision` to identify the exact existing definition and ordered settings for review.

Clipping and flat-sample counts use absolute PCM. Preservation measures use RMS-matched quality evidence. Delivery bounds prefer decoded measurements when present. Signed transient loss is scored by distance from zero so attack exaggeration cannot earn a benefit. For qualitative measurement uncertainty, the conservative margin is `(1 − confidence) × normalizationSpan`. Reference matching uses the lowest applicable row and metric confidence across both renders, requires at least 0.5 and excludes mismatched material. This margin is a scoring heuristic, not a statistical confidence interval. Stage changes count differing positions in the ordered processing chain, including additions and removals. Missing required evidence cannot earn points. Every decision leaves release approval with the operator.

## Beauty and body reshaping

OpenCut applies beauty as the first recipe on a timed video asset. Its CPU worker
runs locally without a display server. The recipe keeps the original media and
makes a lossless RGB MOV for OpenCut's normal preview and export paths.
For a first skin edit, [analyze the source](#analyze-and-bind-a-target)
and [preview the glow preset](#preview-the-glow-preset).

### Set up the CPU backend

The tested host is Apple Silicon macOS with Python 3.12 and FFmpeg 9.1. MediaPipe
also publishes Linux x86-64 wheels. Linux execution needs independent
qualification. The backend is CPU-only. On Linux the MediaPipe wheel can still
require shared graphics libraries, including `libGLESv2.so.2` from Debian's
`libgles2` package. Preflight loads MediaPipe's image runtime and checks package
versions and model hashes. Processing uses the installed models.

Install into an isolated Python environment and download the three pinned model
files. FFmpeg and ffprobe must be on PATH.

```sh
python3.12 -m venv ./beauty-python
./beauty-python/bin/python -m pip install \
  'mediapipe==0.10.35' 'opencv-contrib-python==4.12.0.88' \
  'numpy==2.2.6' 'av==16.1.0'
mkdir -p ./beauty-models
origin=https://storage.googleapis.com/mediapipe-models
curl -fsSL "$origin/face_landmarker/face_landmarker/float16/1/face_landmarker.task" -o ./beauty-models/face.task
curl -fsSL "$origin/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task" -o ./beauty-models/pose.task
curl -fsSL "$origin/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite" -o ./beauty-models/parts.tflite
export OPENCUT_BEAUTY_PYTHON="$PWD/beauty-python/bin/python"
export OPENCUT_BEAUTY_MODELS="$PWD/beauty-models"
opencut beauty preflight --json
```

The CLI archive includes the worker sources and requires a separately installed
Python environment and pinned model files. The models are Apache-2.0 and come
with their own model cards. [Face Landmarker](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker)
[Pose Landmarker Full](https://huggingface.co/litert-community/MediaPipe-PoseLandmarker-Full)
[Selfie Multiclass](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-Selfie-Multiclass)

### Analyze and bind a target

```sh
opencut beauty capabilities --json
opencut beauty analyze source.mp4 --recipe-cache ./cache --json > analysis.json
analysis_id=$(jq -r .id analysis.json)
opencut beauty inspect "$analysis_id" --recipe-cache ./cache --output ./targets --json
```

The analysis receipt lists shots, ambiguous intervals, tracks, detected face,
pose and skin spans, representative source frames, the analysis dimensions,
the source fingerprint, the decoder settings and model hashes. Each region's
coverage includes supported, missing and unreliable observations with
confidence ranges where the model supplies a score. The frame
database contains per-frame PTS, person masks, semantic parts, and landmarks.
Track IDs are specific to the analysis and shot. They identify a subject within
footage. Use the sample and interval together to select the intended subject.
A region span indicates available observations. An effect still checks
visibility and protection before applying changes.

To correct a short track association, supply `--edit corrections.json` to
`beauty analyze`. Each entry has `frame` (zero-based source ordinal),
`shotId`, `trackId` and `anchor` (a normalized x/y point near the target's
torso or face). Each correction must uniquely match a visible detection and
a previously observed track in the same shot. After 0.22 seconds without a
trusted observation, automatic reacquisition uses a new track. An explicit
correction can restore the earlier track at a clear frame after an occlusion.
`correctionsApplied` lists accepted anchors and identifies reattachments.
Merged person masks and unresolved faces pause assignment until the people
can be identified again. Corrections create a new analysis ID. Resolve its
targets again.

When the edited file is an excerpt, supply the uncut original to add verified
background observations without changing the excerpt's render clock or
pixels as input. Use the original timestamp at which the excerpt starts.

```sh
opencut beauty analyze excerpt.mp4 --context-source original.mov --context-start 0.6 \
  --recipe-cache ./cache --json > analysis.json
```

The excerpt must contain a single shot and at least three identifiable frames.
Both inputs must have the same decoded dimensions, up to one million pixels per
frame. The matching interval must fall within the first 180 seconds of the
original. The worker verifies foreground motion and visible background at
distributed timestamps and retains observations from the matching shot.
The analysis ID includes the original's fingerprint and offset. The original
recording is read during analysis. Rendering uses the cached observations and
the unchanged excerpt. The strength and visual acceptance policies still apply.

### Write the recipe

```ts
{
  type: 'beauty',
  analysisRef,
  acceptance: 'allow-limitations',
  effects: [{
    type: 'beauty',
    id: 'portrait-main',
    version: 1,
    target: { assetId: 'picture', shotId: 'shot-1', trackId: 'person-1' },
    timeRange: { start: 0, end: 2 },
    parameters: { faceSlim: 0.16, skinSmooth: 0.2 },
    keyframes: {
      faceSlim: [{ time: 0, value: 0 }, { time: 0.4, value: 0.16 }],
    },
    protectedRegions: [{ x: 0.8, y: 0, width: 0.2, height: 0.12 }],
    failurePolicy: { trackingUncertain: 'bypass' },
  }],
}
```

Use the asset ID that owns the recipe. Set one effect per person for independent
settings. Use non-overlapping intervals for multiple effects on the same person.
Use separate asset aliases pointing to the original file when two placements
need different looks. Both can reference the same analysis receipt.

`enabled` defaults to true. Each control defaults to zero. The neutral path
uses the original source directly and requires no receipt or inference runtime.
Active targets must resolve against the current source bytes and worker version.

| Parameter                      | Range   | Operation                                                                         |
| ------------------------------ | ------- | --------------------------------------------------------------------------------- |
| `faceSlim`                     | 0 to 1  | Narrows sides of the lower face around a fixed central core                       |
| `headReduce`                   | 0 to 1  | Moves the observed head contour toward a fixed neck attachment                    |
| `eyeEnlarge`                   | 0 to 1  | Expands an open eye within the protected face interior                            |
| `bodySlim`                     | 0 to 1  | Narrows the torso and contributes a smaller amount to supported limbs             |
| `waistSlim`                    | 0 to 1  | Narrows the shoulder-to-hip waist estimate with arm protection                    |
| `legSlim`, `armSlim`           | 0 to 1  | Narrow visible segments across the local bone axis, tapering at joints            |
| `armLength`                    | 0 to 1  | Extends each visible shoulder–elbow–wrist chain along its bone directions         |
| `legLength`                    | 0 to 1  | Lengthens legs in supported upright stances while anchoring the feet              |
| `skinSmooth`                   | 0 to 1  | Blends in an edge-aware filtered detail layer inside the skin mask                |
| `skinBrighten`                 | 0 to 1  | Lifts skin midtone lightness with a rolloff at both ends                          |
| `skinEvenness`                 | 0 to 1  | Softens local chroma variation while retaining luminance texture                  |
| `skinGlow`                     | 0 to 1  | Lifts brighter skin with a gradual rolloff near white                             |
| `blemishRemoval`               | 0 to 1  | Attenuates small red or dark spots based on nearby skin                           |
| `darkCircles`                  | 0 to 1  | Lifts local shadows below the tracked lower eyelids                               |
| `warmth`, `tint`, `saturation` | −1 to 1 | Adjust warmth, tint and chroma independently                                      |
| `facialRedness`                | 0 to 1  | Reduces local red excess in the central face while avoiding outer cheeks and lips |

#### Percentage controls

Spread the fields returned by `beauty()` into a tracked effect. Use 0–100
for strengths and −100 to 100 for `warmth`, `tint`, and `saturation`.
The helper returns normalized `parameters` and `skinOptions`.
Direct recipe values and keyframes still use the ranges in the table.

```ts
import { beauty } from '@opencut/sdk';

const settings = beauty({
  skinSmooth: 35,
  skinBrighten: 20,
  skinEvenness: 30,
  skinGlow: 15,
  blemishRemoval: 65,
  darkCircles: 60,
  texturePreserve: 85,
  makeupProtect: 90,
});
```

Use `...settings` in place of the example's `parameters` field. Remove
the `faceSlim` keyframes too if you want skin changes alone. A keyframe
can activate a control even when it is absent from `parameters`.
Both optional `skinOptions` strengths default to zero and stay fixed during
an effect. `texturePreserve` restores fine detail lost to smoothing.
`makeupProtect` reduces changes near feature boundaries and in areas
whose color differs from the facial baseline. It can also protect redness.
Neither option activates the worker alone. These filters use tracked masks
and local color estimates. They can soften freckles or mistake makeup for
a blemish. Use protected regions for marks that must remain unchanged.
Under-eye correction requires visible facial landmarks. Missing shadows or
spots may produce no measurable change and fail complete coverage.

#### Face and body geometry

Head reduction uses facial landmarks and semantic hair where available. In
wide shots it can use a connected person silhouette around a reliable pose.
The silhouette must bound the crown and sides before it can drive the warp.
Face and eye controls still require detailed facial landmarks and semantic
support. When verified original-shot context is available, the worker
can keep cheek narrowing and head contraction active independently around
unresolved background. If the transition around a protected point is too
abrupt, the worker widens it and repeats the same geometry check. It takes
an alternate deformation only when both measured changes improve or stay
equal and no requested control loses effective strength.

Strengths are artistic controls. Arm lengthening keeps the shoulder attachment
fixed and extends the two arm segments from it. It uses a shared elbow transform
so the segments stay joined. One-sided coverage, insufficient space and unclear
wrist or elbow boundaries are reported explicitly. If a nearby accessory
overlaps the edit, the worker can hold it in place when the wrist and hand
remain independently visible. When neither full arm edit is available, a
supported elbow bend can lengthen with the shoulder and wrist anchored.
The report shows reduced coverage when the bend reaches only part of the
requested length.

Leg lengthening requires both knees and ankles, plus a visible heel or toe on
each side. It anchors the observed feet at their individual screen positions and
moves the pelvis and upper body upward within available headroom. For a small
ankle landmark offset, the selected person's mask must show a continuous shoe
between the corrected point and an observed heel or toe. Larger corrections
within the bounded search require a connection checked at pixel spacing.
A single inconsistent ankle chain on a high-resolution leg edit can be
recovered from the neighboring observations of the same person. The estimate
must be supported by the visible knee and shoe in the current frame, even
when the detector swaps leg labels. The worker can use verified background
from elsewhere in the same shot and pin unresolved areas locally before
retrying the warp. It attenuates
or fails when headroom is insufficient and bypasses unsuitable stances or missing
foot geometry. Torso and local adjustments combine with diminishing gain. Eye
enlargement remains independent of lower-confidence contour reconstruction.

Use `skinScope: 'face'` (default) or `'visible-target-skin'`.
`facialRedness` and `darkCircles` always use the face scope. Masks and feature exclusions
protect eyes, eyebrows, lips, nostrils, hair and clothing. Author protected
rectangles in normalized oriented source coordinates. An optional
`timeRange` on a rectangle uses the same clock as the effect. Protection for
other detected people and overlapping face occluders is always active.

#### Time and color

Analysis uses the original presentation timestamps with the first decoded
picture at source time zero. All authored beauty times are seconds from that
origin. Start is inclusive and end is exclusive. Keyframes override the
corresponding base parameter, clamp to their endpoints, and use `linear`
(default) or `hold` interpolation. Analysis coordinates are top-left oriented
pixels on a surface whose longest edge is at most 512. Protected regions are
normalized against the full oriented source.

The worker processes the full source once so a seek or short preview gets the
same surrounding observations as a full export. Later asset recipes and the
regular timeline apply trim, source windows, speed, crop, scale, rotation,
transitions and grade. A repeated segment samples the same source-stage
pixels. Beauty uses symmetric context up to two observations per side within
0.12 seconds for landmarks and masks. Reconstruction can consult three
additional observations from the previous 0.75 seconds in the same shot.
The worker aligns local observations before smoothing and keeps
the current eye geometry for blinks. Shot boundaries reset association and
block temporal lookup. At four megapixels and above, a missed detection can
retry inside the confirmed black bars of a shot. The retry maps observations
back to full-frame coordinates, and delivery retains the original framing.
For wide high-resolution shots, the worker can also look for a second
person in an overlapping region when the primary pass detects one person.

Supported inputs are progressive, right-angle oriented, square-pixel, 8-bit SDR
video, up to 8,294,400 pixels. Supported tags are BT.709, BT.601 and sRGB.
The worker honors the input matrix and range while unpacking to full-range
encoded RGB. Smoothing works in encoded RGB. The color controls use OpenCV's
sRGB-based CIELAB conversion. The worker retains source primaries and transfer
tags in the lossless intermediate and uses OpenCut's normal SDR delivery profile
for the encoded export. HDR, alpha and other unsupported color configurations
fail preflight on the source. The worker checks decoded frame count, each PTS
and frame duration before publishing a recipe output.

#### Protection and failure policy

Skin processing precedes geometry. The worker combines local inverse fields,
composes them with any leg lift, and samples the geometry once. Displacement
feathers out at protected pixels.
A sampled Jacobian must stay within 0.55 to 1.65 and the inverse field must
remain inside the input. Reshaping reconstructs newly exposed pixels using
nearby background observations whose alignment passes a photometric check.
The worker can repair an isolated bad pose sample when the preceding and
following samples agree and the current silhouette supports the joints.
For a missed head outline, nearby outlines from the same track can guide a
new segmentation. The current frame must still show a matching contour.
A clear side profile can also use the outline supported by the visible
eyes, ears, and neck. Connected hair follows the head through that outline.
Stationary background detail confirmed by two other source frames is kept
out of the moving head matte.
For a blurred hand or foot, it preserves the observed soft image edge when
the source and destination background can both be checked in another frame.
For narrow gaps it can estimate a smooth surface from nearby observed colors,
or continue texture only when it can reproduce a withheld band of visible
background. Deeper patches require two prediction methods to agree and both
must reproduce a nearby visible sample. Independently fitted surfaces must
agree at their joins. The worker pins unverified contour patches, feathers
displacement around them, and rechecks the resulting field before rendering.
Reported strengths incorporate the share of each shape deformation retained
after this feathering. If a combined edit loses its measured head or arm
response, the worker can retry with an even lift around the head or a reduced
leg lift. It keeps the retry only when it restores an intended change and
retains every previously measured control. For combined head, arm and leg
edits in a bounded frame, it can also pin the motion that would reveal
unverified background while preserving the other controls. The retry can
use a wider, memory-bounded window of verified observations from the same
shot to recover newly exposed pixels. Use the original recording with a
timeline trim when possible. Sparse, seekable frames from farther along the
same shot can help reconstruct an edited excerpt. These frames still need to
match the visible background. When two
clear frames agree, that detail can also support reconstruction of an
adjacent gap under the same spatial checks. The worker can also retry with
pins limited to verified background edges that the stronger warp would
disturb. A retry must retain the measured strength of each previously applied
control and preserve verified edges around the head.
For combined cheek and head edits, fine hair at the contour can move with
the head when matching source observations verify the background at both
its original and destination positions.
For a textured backdrop, the worker can align wall details across context
frames and match their lighting using visible background. This lets it carry
fine strands through to their roots while preserving brick or mortar beside
them. For high-resolution leg lifts, it can recover a soft outline left at
the old position of an arm or leg when two observations agree on the newly
exposed smooth background.
The report lists reconstruction intervals, distinguishes pixels recovered from
other frames and from spatial estimates, and identifies a representative region
for each effect. The evaluator includes a matched background crop when that
frame falls within its requested interval.

`trackingUncertain` defaults to `fail` and accepts `bypass`.
`invalidGeometry` and `unreliableReconstruction` default to `attenuate`
and accept `fail`. `complete-coverage` (default) fails when a requested
interval is attenuated or bypassed. Choose `allow-limitations` only when the
caller accepts that outcome. Reports preserve the authored strength and show
effective strength ranges, source intervals, and reasons. Skin controls report
coverage individually. For example, smoothing that leaves uniform skin pixels
unchanged is bypassed even if brightening changes those same pixels. Look for
`no-measurable-pixel-change` in the interval report.

For small faces, `skinEvenness` uses distinct local averaging sizes even
when the tracked face is 45 pixels wide or smaller. It still needs color
variation in editable skin. If coverage fails, inspect the affected frames
and check feature exclusions and protected regions. A uniform patch or a
correction too subtle to change an 8-bit pixel can still produce no change.

Geometry intervals with measured cheek, head, arm, or leg response include
the minimum and maximum percentage change and the sample count. The
measurements use the accepted sampling field, head matte, and landmarks. A combined edit's cheek
measurement describes the change in the rendered cheeks. Review each
requested parameter, even when the render exits zero.

Use `acceptance: 'visible-result'` when a sustained, visible reshape matters
more than reaching the exact slider value on every frame. The versioned
`cpu-beauty-visible-v2` profile measures cheek narrowing, head contraction,
and arm and leg extension in the accepted warp. It uses the same 640-pixel
maximum picture width as the side-by-side review.

| Control      | Minimum change                    | Minimum at review size |
| ------------ | --------------------------------- | ---------------------- |
| `faceSlim`   | 1.25% mean cheek-width reduction  | 1.25 pixels            |
| `headReduce` | 2% head silhouette area reduction | 1.25 diameter pixels   |
| `armLength`  | 2% mean arm-chain extension       | 2 pixels               |
| `legLength`  | 2.5% hip-to-ankle extension       | 2 pixels               |

Each measured control must meet both floors for at least 90% of its active
time. For slider values above 0.4, the floors rise linearly to twice their
listed values at maximum strength. No dip below the floors may last longer
than 125 milliseconds. Each requested frame also needs a positive measured
change above 15% of its applicable floors and at least 15% of its requested
strength. At least one measured control is required. Other active controls
still require complete coverage. The `visibleResult` report identifies the
first weak frame, the longest dip, and measured coverage by control.

This visibility profile governs effect response. Geometry checks, masking,
the outside-influence limit, and independent motion review still apply.

### Validate, preview, evaluate, and deliver

```sh
opencut beauty validate edit.sequence.ts --recipe-cache ./cache --json
opencut render plan edit.sequence.ts --recipe-cache ./cache --output final.mp4 --json
opencut preview clip edit.sequence.ts --from 0 --to 48 --quality quality \
  --recipe-cache ./cache --output preview.mp4 --json > preview.json
recipe_key=$(jq -r '.beauty[0].recipeKey' preview.json)
opencut beauty evaluate source.mp4 --result "$recipe_key" --from 0 --to 48 \
  --recipe-cache ./cache --output ./evidence --json > evidence.json
opencut render edit.sequence.ts --quality quality --recipe-cache ./cache \
  --output final.mp4 --json > final.json
```

Preview ranges count project frames. Evidence ranges count decoded source
frames and allow up to 240 frames per comparison. The comparison video shows
original on the left and processed on the right. It starts at zero and
preserves the duration of each selected source frame, including the last
frame in a variable-frame-rate excerpt. The evaluator reopens the encoded
video to verify those intervals before reporting `sourceTiming: passed`.
Independent visual acceptance still requires a separate normal-speed review.

The evaluator writes full frames and available eye, face, arm and leg crops.
The outside-influence metric requires exactly zero changed RGB pixels farther
than 14% of the source diagonal from the observed person occupancy. It reports unevaluated dimensions
explicitly. Its success covers the implemented checks only.

The evaluator also compares the high-confidence core of each detected person
without an applied control on that frame. Any changed RGB pixel in that core
fails `nonTargetPeopleUnchanged`. A shot with no observed unselected person
leaves that check unevaluated. The diagnostic counts and reports the worst
affected frames with the shot and track identifiers.

The source-motion residual aligns consecutive original frames using checked
optical-flow correspondences. It reports the sample count, frame transitions,
95th percentile and worst RGB edit difference for skin, contours and nearby
background. The measurement uses frames with constant applied controls and
skips shot changes, uncertain motion and authored strength changes. It
complements the unchanged independent visual rubric.

Use the same quality, framing, and output resolution for final-quality
comparison. For the finished MP4, use `opencut verify export` and the
source-comparison mode of `opencut review` in addition to inspecting the recipe
evidence. Review normal-speed sequences across motion, occlusion, crossings,
shot cuts and intentional strength changes. Check these independently.

- The requested person changes in the intended direction, with joints, lids,
  expression, gaze and normal proportions intact.
- Other people and foreground objects remain in front where expected.
- Hair and clothing edges, background lines and texture hold through motion.
- Skin detail, makeup, lighting and complexion remain plausible.
- Every attenuation and bypass is disclosed and acceptable for delivery.

Use at most three preview attempts per look. If a pass fails, lower the
responsible control, tighten the interval, correct the track, or add a
protection region based on the evidence. Preserve the best valid result.
Report `not-evaluated` whenever a required measurement or motion review is
missing.

### Preview the glow preset

The [parameterized definition](../examples/video/beauty.sequence.ts) supports the
`glow`, `skin`, `subtle`, `portrait`, `body`, `full` and `neutral` looks. Give it a relative
`source` path, `analysisRef`, project `frameRate` and `frames`, and a
`people` array of `{ shotId, trackId, start, end, look, fadeIn }`. Add
multiple people to configure simultaneous targets. Set `fadeIn: true` for
time-varying strength. Use `allowLimitations: true` with partial visibility,
or omit it to fail on bypass. Supply normalized rectangles with `protect`
to reproduce a protection conflict. Use the example with `--params` on
validate, preview and render.

Only `look: "glow"` accepts a per-person `skin` object. Omit a field to
keep its preset value. Set it to zero to disable that control.

| Control           | Default | Control         | Default |
| ----------------- | ------: | --------------- | ------: |
| `skinSmooth`      |      35 | `skinBrighten`  |      20 |
| `skinEvenness`    |      30 | `skinGlow`      |      15 |
| `blemishRemoval`  |       0 | `darkCircles`   |       0 |
| `texturePreserve` |      85 | `makeupProtect` |      90 |

Copy the example beside `source.mp4`. Run these commands there after
analysis, using the same cache. This example assumes a 24 fps source with
`person-1` visible throughout the first second of `shot-1`. Substitute the
IDs from `beauty inspect` and adjust the range for your clip. The example
renders a 640 × 360 canvas.

```sh
jq '{
  source: "source.mp4", analysisRef: .id, frameRate: 24, frames: 24,
  people: [{
    shotId: "shot-1", trackId: "person-1", start: 0, end: 1,
    look: "glow", skin: {skinSmooth: 25, skinGlow: 10}
  }]
}' analysis.json > glow.json
opencut beauty validate beauty.sequence.ts --params glow.json --recipe-cache ./cache --json
opencut preview clip beauty.sequence.ts --params glow.json --from 0 --to 24 \
  --quality quality --recipe-cache ./cache --output glow.mp4 --json > glow-preview.json
jq '.beauty[].intervals[] | {parameter, status, effective, reason}' glow-preview.json
```

The report lists the four active effects separately. The two protection
settings modify those effects and have no independent coverage entries.
For a skin-only edit, use the default `complete-coverage` policy.
`visible-result` requires at least one measured reshape control.

### Cache and operating limits

The analysis ID binds source bytes, the decode configuration, corrections,
platform, worker code, runtime versions and model checksums. Strength edits
reuse analysis and create a different picture recipe entry. The CLI validates
receipts and hashes before reuse. A new render checks its Python and package
versions against the analysis receipt. If the runtime differs, restore the
recorded Python and package versions or analyze again with a supported
runtime. Run analysis again and update `analysisRef` after a worker revision.

The effective memory limit is part of the render key because it controls
how many background observations the worker can use. A budget change can
rebuild the picture while reusing the existing analysis. Keep the same
`--recipe-memory-bytes` setting across render planning, preview and export
when comparing them. A cached render includes the picture and its processing
report. Interrupted work never publishes an incomplete entry. Retry the
original command to use completed work. Partial analysis and partial beauty
encodes restart. The job ID appears in command and progress JSON. Send
SIGINT or SIGTERM to cancel the foreground job.

Use `beauty inspect` to verify a cache entry and `beauty remove` with an exact
analysis ID to remove it. Removing an entry affects the cache only and can
invalidate projects that reference it. A copied package still needs access to
the original analysis cache and the configured runtime. Use the same cache
root for all commands.

Analysis streams one decode at a time. Rendering buffers the current frame
and neighboring source observations, writes one frame at a time and verifies
the intermediate before publication. On high-resolution footage, body warps
can use a padded, source-resolution window around the person. The padding
accounts for possible movement and background reconstruction. Large arm
maps and geometry checks use bounded row bands. Edge fitting uses padded
tiles at source resolution. If a combined high-resolution head, arm, and
leg warp produces no usable geometry, the renderer can retry supported upper
body or individual controls through the same checks. The report identifies
any omitted controls. Beauty inputs with at least 3,000,000 pixels per
frame, including 1440×2560 portrait footage, default to a worker limit of
up to 2 GiB. Set `--recipe-memory-bytes 4294967296` to request 4 GiB for
these inputs. The host may cap the effective limit. Tune `--recipe-temp-bytes`
and `--recipe-timeout-ms` for the workload. Inputs with dense overlaps, fine
hair or large camera moves can exceed the current
tracking, segmentation or reconstruction envelope. Model coverage, temporal
review, and visual acceptance are separate checks. Hardware and dependency
changes can change inference results.

### Require independent visual acceptance

The evaluator accepts `--notes review.json` from a separate normal-speed
review. The review records `version: 1`, `profile: "cpu-beauty-evidence-v1"`,
the exact `recipeKey`, `startFrame`, `endFrame`, `reviewer`, and
`normalSpeed: true`. Its `checks` map uses the names in
`profileSettings.requiredIndependentChecks` from the evidence. Each check is
`passed`, `failed`, `not-evaluated`, or `unsupported`. Its `findings` array
contains `check`, `frame`, `severity`, `message` and optional `shotId` and
`trackId`. Use `--require-visual` to require passing independent checks.
An unreviewed or failed gate exits nonzero.
