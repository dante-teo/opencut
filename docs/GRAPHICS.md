# Graphics

Use `kind: 'graphic'` for SVG, React, [TypeScript frame providers](#typescript-frame-providers)
or [external scripts such as Python](#external-frame-renderers).
A graphic is a surface with optional transparency on an ordinary video
track. Place it above or below any other visual track and use the existing
fit, crop, position, scale, rotation, opacity, and outer keyframes.

## Install the optional React browser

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

## Author a component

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
  version: 2,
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
and output resolution controls scale the complete composition. Explicit
version 1 definitions accept the original media kinds. A definition with
only React or SVG graphics defaults to version 2; providers require version 3.

Animated graphics require `durationFrames` and an exclusive `sourceOut`.
At the placement above, timeline frame 24 samples source frame 6. Trimming
or splitting preserves the source offset and duration. At fractional speeds, integer sampling rounds down to a source frame.
Frame providers also receive the exact source time.
Slow playback can repeat samples and fast playback can skip them. An output
FPS override resamples the finished composition. Outer visual keyframes
remain clip-local. Use opacity keyframes or component animation for graphics
entrances and exits.

For a graphics-heavy cut, try
`opencut preview edit.video.ts --watch --ui --size 540 --fps 15`.
When the preview samples evenly spaced project frames, OpenCut can skip
drawing the frames in between. For example, a one-second animation at
60 fps can use frames 0, 4, 8, …, 56 for a 15 fps preview. Clips that start
midway through the preview follow the same sampling grid. Transition blends
and uneven sampling intervals can still require every project frame.
This optimization applies to [Live Preview](CLI.md#playback-quality-and-buffering).
Exporting with `render --fps 15` still resamples the completed composition.

For faster updates during editing, put independently editable scenes in
separate clips and React modules. Changing a shared module can invalidate
every section that uses it. For an animation that settles into a still
image, see [Reuse a settled graphic](#reuse-a-settled-graphic).

## Runtime API and assets

Use `@opencut/graphics/react` and `@opencut/graphics/templates` in components.
For editor type checking, [link the bundled graphics package](INSTALL.md#use-the-bundled-sdk-from-a-node-project).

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

## Design a motion sequence

Start with [motion direction](MOTION.md) for choreography and review, then
[recipes](RECIPES.md) for sampled typography, layout, particles and accents.
The compiler supplies `@opencut/graphics/recipes` alongside the React hooks.

## Anime.js motion graphics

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

The [Tideline example](../examples/motion/tideline/tideline.video.ts) is a
13-second 1080p30 project with transparent Anime.js layers, an ordinary SVG
underlay, and audio cues on an OpenCut track. It includes compatible path
morphs, staggered and clipped type, a drawn stroke, motion paths and layered
transitions. Its [asset credits](../examples/motion/tideline/ASSETS.md) travel
with the example.

```sh
opencut validate examples/motion/tideline/tideline.video.ts --json
opencut preview frame examples/motion/tideline/tideline.video.ts --frame 154 --quality quality --output tideline-frame.png
opencut render examples/motion/tideline/tideline.video.ts --quality quality --output Tideline.mp4
opencut package examples/motion/tideline/tideline.video.ts --resource ASSETS.md --output tideline-bundle
opencut package verify tideline-bundle
```

## Frame-scoped React props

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

## Static SVG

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

## Templates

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

## Preview, export and transfer

```sh
opencut validate graphics.video.ts --json
opencut preview frame graphics.video.ts --frame 65 --quality quality --output frame.png
opencut preview contact-sheet graphics.video.ts --output sheet.png
opencut preview graphics.video.ts --watch
opencut render graphics.video.ts --picture-cache ./render-cache --output final.mp4
opencut package graphics.video.ts --output ./bundle
opencut package verify ./bundle
```

For the checkout example, use `examples/video/graphics.video.ts` as the
definition and `--root examples` when packaging. OpenCut reuses a browser
within each render and bounds the source-frame memory cache. The existing
picture cache also stores verified graphic PNG samples, up to 256 MiB of
new samples per render. Source reuse depends on code, resources, props,
duration, rate, size, and the renderer. The cache directory can be shared
between exports. Previews use the same frame renderer as
export. Compare equivalent quality and size settings to separate animation
timing from normal MP4 compression differences.

A version 2 package includes editable local sources and a captured executable
React bundle. It renders without the original project's dependencies once the
matching Chromium Headless Shell and OpenCut runtime are installed. Use the
package manifest's `graphics` map to look up a bundle by asset ID. Add any
required project attribution and font notices with `--resource`. OpenCut carries
the license files of bundled Node dependencies in `graphics/notices.txt`
when available.
Verification checks inventory and hashes without executing the bundle.
Preview and export render the captured bundle in Chromium. Use packages
from sources you trust.

## Declarative scenes

Use a version 3 definition and a graphic asset with `renderer: 'scene'`.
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
see [visual keyframe easing](VIDEO_DEFINITIONS.md#visual-keyframe-easing).

Channel `before` and `after` accept `clamp`, `extend` and `identity`.
`extend` uses the adjacent segment's linear slope. `identity` passes
through the mapped source coordinate. Channels can delay, change speed and
repeat with `cycle: { mode: 'loop' | 'ping-pong', duration }`. Use a path
node's `draw` to reveal a stroke. A node's `follow` accepts a path, progress
and optional orientation along the tangent. The SDK also exports
`interpolate`, `interpolateColor`, `sampleMotion`, `sequenceTime`,
`staggerTime`, `cycleTime` and `seededVariation`.

## Sampling and capture

Scenes, Lottie and Three.js use the exact graphic source clock. A trusted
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

## Lottie and Three.js

The optional runtimes are Lottie Web 5.13.0 and Three.js 0.184.0. Use the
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
- `renderer: 'three'` takes a `scene: { version: 1, camera, lights, ... }`.
  Use a perspective camera, ambient or directional lights, local box and
  sphere meshes, standard materials, captured textures and animated
  transforms. An optional local `.glb` adds self-contained GLB 2.0 triangle
  geometry and can seek a named animation. GLB files allow up to 16 MiB
  and 200,000 triangles. The adapter rejects GLB extensions, external URIs,
  skins, sparse accessors, morph targets and embedded GLB textures.
  Procedural meshes accept declared local raster textures. The optional
  animation uses its actual duration and explicit `hold`, `loop` or
  `error` behavior. The WebGL2 renderer waits for shader preparation and
  graphics completion before capture and releases its context on disposal.
  The logical surface limit is 2,073,600 pixels.

For compiled assets, `opencut timeline inspect ... --frame N --json`
reports source sample times, dependency key, renderer and logical
dimensions. Declarative text boxes are sampled in their parent scene space.
`opencut doctor --json` lists graphics versions, prerequisites
and limits, with JSON Schemas in the `graphicsSchemas` object.

## Audio-dependent graphics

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

[`--audio-copy`](CLI.md#copy-an-approved-audio-mix) replaces the soundtrack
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

## Reuse a settled graphic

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

## Full-frame shaders

A Three.js asset can run a GLSL fragment function over a single video input
or generate a procedural image. This example expects a video asset named
`camera` with at least 48 project frames. Place the graphic on a video track
with `sourceOut: 48`. Place any wanted audio separately.

```ts
const effect = {
  kind: 'graphic',
  renderer: 'three',
  durationFrames: 48,
  mediaFrames: { shot: { asset: 'camera' } },
  scene: {
    version: 1,
    camera: { position: [0, 0, 5], target: [0, 0, 0] },
    lights: [{ type: 'ambient', color: '#ffffff', intensity: 1 }],
    shader: {
      input: 'shot',
      parameters: [
        {
          keys: [
            { at: 0, value: 0 },
            { at: 47, value: 1 },
          ],
        },
      ],
      fragment: `
        vec4 effect(vec2 uv) {
          vec4 c = texture2D(uSource, uv);
          float gray = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
          return vec4(mix(c.rgb, vec3(gray), uParams[0]), c.a);
        }`,
    },
  },
};
```

Return straight RGBA in display space. UV coordinates run from bottom left
to top right. The adapter clamps channels and premultiplies alpha. Use
`uResolution` (vec2), `uSeconds`, `uFrame` (fractional source clock) and
`uParams[0..7]` (float slots, zero by default). Omit both `input` and
`mediaFrames` for a procedural shader. The optional frame-source offset
uses rational seconds. A shader occupies its own surface, without meshes
or a GLB. Camera and lights remain required by the Three scene schema.

Use trusted, bounded code with defined arithmetic. The adapter limits
fragment source to 16,384 characters, disallows preprocessor directives,
and uses the existing WebGL2 capture and resource limits. Keep loops short.
A source-length cap cannot bound arbitrary shader execution. Chromium runs
the same software WebGL path for preview and export. Keep the runtime pinned
for repeatability. GPU driver and browser changes can affect floating-point
results.

Add up to seven more fragment bodies in `shader.passes`. Each implements
the same `vec4 effect(vec2 uv)` function and reads the preceding pass from
`texture2D(uSource, uv)`. Passes share the animated parameters and clock.
Intermediate colors use straight RGBA in at most two reusable render targets.
Only the final pass premultiplies alpha. Each body has the same length limit.

## Frame-driven SVG projects

Start with [the chart](https://github.com/dante-teo/opencut/tree/main/examples/chart) (`edit.video.ts`, `Chart.tsx`, manifest and lock) or [the roll](https://github.com/dante-teo/opencut/tree/main/examples/roll) (also `cut.ts`, nested artwork, JSON palette, synthetic footage and sound). Copy either directory **without node_modules** to work independently. Use Node 24.12.0, pnpm 11.20.0 and an installed OpenCut CLI. Follow [optional Chromium setup](#install-the-optional-react-browser) for both. From the checkout root:

```sh
cd examples/chart
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts
opencut doctor --json
opencut preview edit.video.ts --watch --ui
# In another terminal in the same project directory:
opencut preview frame edit.video.ts --frame 42 --quality quality -o frame.png
opencut preview clip edit.video.ts --from 36 --to 48 --size 720 --quality quality --picture-cache ./cache -o range.mp4
opencut render edit.video.ts --picture-cache ./cache -o final.mp4
# Use a fresh destination; stop if packaging fails.
opencut package edit.video.ts --output ../chart-bundle && opencut package verify ../chart-bundle
# Transfer only chart-bundle to a clean runtime host. From its parent:
opencut package verify ./chart-bundle && opencut render ./chart-bundle/opencut.bundle.video.ts -o chart-relocated.mp4
```

For example, keep `Chart.tsx` and replace `edit.video.ts` with this trimmed placement:

```ts
import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  version: 2,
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

Replace the path generator, not the timeline. `useGraphicTiming()` already accounts for placement and trim. Divide `exactSourceTime.numerator` by its denominator for continuous seconds; `seconds` follows the integer source frame even at fractional speed. React remounts per request. Share only immutable inputs, never an advancing player. Keep a fixed design viewBox, use timing width/height for the surface and leave fit/crop to the clip. For 4K60 derive the definition with `create4K60Delivery`, as in `roll/delivery.video.ts`; changing encoder fps alone does not create new poses.

Prefer JSX paths. For trusted self-contained SVG strings use the encoded `<img>` in `roll/Roll.tsx`: local gradients, masks and clips stay in one image document. Encoding is not sanitization. Never inject arbitrary XML into the DOM. Declare files in `resources`; don't depend on external URLs, scripts or fonts inside an image. The host waits for image decoding and document fonts; register additional promises with `useGraphicReadiness()`. For missing imports install from the consumer directory, not the workspace. For blank images check XML, fragment IDs and resource names. Edit files on disk, not in the read-only review UI.

### 逐帧 SVG 项目

复制[图表](https://github.com/dante-teo/opencut/tree/main/examples/chart)或[翻滚示例](https://github.com/dante-teo/opencut/tree/main/examples/roll)，不要复制 `node_modules`。按上方命令在示例目录独立安装锁定依赖，按[浏览器说明](#install-the-optional-react-browser)安装 Chromium Headless Shell。使用 `edit.video.ts` 编排轨道，修改 TSX 或其导入的图形文件，在只读预览中检查。`preview clip` 的结束帧不包含在范围内。打包后只需将 `chart-bundle` 或 `roll-bundle` 复制到有相同运行环境的新位置，验证后渲染，无需原项目依赖。

`useGraphicTiming()` 已处理位置、裁剪和变速。连续运动用 `exactSourceTime` 分子除以分母得到秒数；`seconds` 对应整数源帧。每次请求都会重新挂载，不要依靠上一帧。固定设计坐标 `viewBox`，按请求尺寸绘制；用 `create4K60Delivery` 派生交付版本。优先用 JSX；可信的完整 SVG 可编码为独立图片，保留内部渐变、蒙版和裁剪引用。编码不是清洗，切勿注入外部 XML。通过 `resources` 声明本地文件，不依赖网络。导入失败时检查示例目录的安装；空白图片请检查 XML、引用 ID 和资源名。

## External animation

For Node Canvas, native dependencies or sequential RGBA output, see the
[three-shot workflow](../examples/external-animation/README.md). Generate
ordinary video assets externally and use one SDK definition for review and
delivery. OpenCut handles picture assembly and continuous audio. For a
renderer that can answer independent frame requests in the offline worker,
use the provider interface below.

## TypeScript frame providers

Copy [overlay.video.ts](../examples/provider/overlay.video.ts) and
[stripe.ts](../examples/provider/stripe.ts) beside a two-second or longer
`footage.mp4`. With the graphics runtime and pinned Chromium installed, run:

```sh
opencut preview frame overlay.video.ts --frame 15 --output stripe.png
opencut render overlay.video.ts --output overlay.mp4
```

The second video track paints a moving translucent stripe above the footage.
Version 3 assets use `kind: 'graphic', renderer: 'provider', path: 'stripe.ts', durationFrames: 60`.
Only load trusted code. The default function executes in the same offline
graphics worker as other adapters, not in Live Preview. Use static local
imports for helpers and `resources: {palette: 'colors.json'}` for external
inputs. These are captured and hashed with the module. Read
`request.resources.palette` as a data URL. Don't fetch undeclared inputs.
See the [SDK contract](SDK.md#frame-providers) for pixel and timing rules.

## External frame renderers

Use a trusted local script when your effect needs Python, OpenCV or other
native libraries. OpenCut requests the pixels it needs and handles placement,
compositing, audio and delivery. A script can paint an entire shot or just
a transparent overlay. No intermediate video is required.

**Only enable this for projects you trust.** The interpreter runs unsandboxed
with your account's permissions. Set `OPENCUT_FRAME_RUNTIME` to an absolute
executable path, such as `/path/to/venv/bin/python`. OpenCut passes the
absolute script path as its only argument and starts it in the definition
directory. All external graphics in that process use the same interpreter.
[Packaging](CLI.md#portable-projects) fails if the definition contains an external renderer.

### Try a 0.6-second preview

From a [built checkout](README.md), use the [sweep definition](../examples/provider/sweep.video.ts),
[Python 3 script](../examples/provider/sweep.py) and [palette](../examples/provider/palette.json).
They need no footage, third-party Python packages or Chromium. Run from the
repository root. The subshell keeps the interpreter setting local to this run.

```sh
(
  set -e
  export OPENCUT_FRAME_RUNTIME="$(command -v python3)"
  video=examples/provider/sweep.video.ts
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
`opencut preview edit.video.ts --watch --ui`.

### Declare the inputs for a shot

In a version 3 definition, put an entry like this under `assets`. Paths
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

### Pixel protocol v1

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
  repeat or go backward. See [provider timing](SDK.md#frame-providers).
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

### Watch, cache and cleanup

OpenCut separates cached samples by source time and raster size. Changes to
the script, declared file identities or interpreter invalidate the whole
provider. For independent edits, use separate assets for separate shots.
Use `--picture-cache` to [reuse source frames across renders](#preview-export-and-transfer).

Watch mode tracks the configured interpreter path even if the file is
missing. Installing or replacing the interpreter at that path triggers a
retry. Restart the watcher to change `OPENCUT_FRAME_RUNTIME` itself.

Before cleanup, run `opencut inspect dependencies edit.video.ts --json`.
Keep the script, source clips, imported helpers, arrays and matrices.
List every file the script reads in `resources` so OpenCut can track it.
Record library versions separately. If a library update changes the pixels,
change a version prop to invalidate cached frames.
