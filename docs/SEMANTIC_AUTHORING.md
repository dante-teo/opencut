# What should follow a revised take?

This comparison uses Hypit commit [11ddf34](https://github.com/hypit-ai/hypit/tree/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3)
and OpenCut baseline `e306564`. It is a source review. I did not execute
Hypit's providers or evaluate the quality of a generated imitation.

## Hypit implementation

- The [markup frontend](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/markup/src/frontend.ts) reads SVML author
  documents. The [recipe frontend](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/recipe/src/frontend.ts) parses
  SVS style records. The [run parser](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/markup/src/run/syntax.ts)
  handles SVRun instructions. The [compiler](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/compiler/src/compiler.ts)
  resolves source dependencies into a graph. The explainer's
  [script](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/examples/complex-explainer/productions/explainer/authors/script.svml),
  [style sheet](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/examples/complex-explainer/productions/explainer/recipes/composition.svs)
  and [render run](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/examples/complex-explainer/productions/explainer/runs/render.svrun)
  show separate authoring, presentation and build choices, including reuse
  of previous outputs.
- [Script conversion](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/script/src/narrative.ts) preserves named
  selections as pairs of anchor IDs and moments as individual anchors.
  [Selection resolution](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative/src/selection.ts) maps
  segment and token edges to authored ranges before media placement.
  [Alignment](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative-speech-alignment/src/align.ts) can
  compare groups of normalized tokens against speech evidence using edit
  distance. [Timing localization](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative-speech-alignment/src/locate.ts)
  operates within a normalized segment. This is distinct from asking an
  agent to find the same words in an unrelated new recording.
- [Projection](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative-temporal/src/projection.ts) maps local
  timing to a timeline, checking identities, duplicate boundaries and
  missing references. The [semantic surface](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative-temporal/src/surface.ts)
  accepts a segment, selection or moment and builds instant or window
  operations. A new alignment and placement can move dependent elements.
  A fixed time expression in the [timeline author](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/timeline-author/src/surface.ts)
  remains a fixed choice.
- [Caption projection](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/narrative-caption/src/project.ts)
  checks bindings to source tokens. [Visual layers](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/visual-track/src/surface.ts)
  and [audio clips](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/audio-track/src/surface.ts) consume windows,
  so the same timing can drive inserts, graphics and sound. I verified
  caption entrance and exit settings in the explainer sheet. I did not
  establish a general speech-triggered two-clip transition planner.
- The [agent guide](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/skills/hypit/SKILL.md) and
  [reference workflow](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/skills/hypit/references/creation/reference-video.md)
  ask the agent to interpret pacing, purpose, motion and sound. There is
  concrete support for [labeled frame grids](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/media-local/src/frame-grid.ts),
  [editable parameters](https://github.com/hypit-ai/hypit/blob/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3/packages/studio/src/parameters.ts) and reusable
  recipes. Those paths do not establish automatic recovery of an arbitrary
  video's complete style or editable project.

## OpenCut decisions

OpenCut already had trusted TypeScript [parameter validation](../packages/core/src/video-authoring.ts),
[scoped sequences](../packages/core/src/video-sequence.ts), [narration](../packages/core/src/narration.ts),
and [transcript cues](../packages/core/src/transcript.ts). Indexed speech
picks already packed clips and preserved their word timings. Agents had to
find new indexes after insertions, translate cue-local times, handle leading
padding, and calculate source out points separately for every dependent layer.

The [new SDK](SDK.md#semantic-timing) resolves a literal phrase against
reviewed alignment, then shares the output span across layers. Explicit
text and occurrence checks keep a creative choice visible in code. A source
event follows trim, speed and placement. A marker follows its authored
timeline frame. A named TypeScript variable can refer to either. A window
can start in one cue and end in another, even though a single phrase query
stays inside one alignment unit.

The [compiler](../packages/core/src/video-compiler.ts) still receives ordinary
definition fields. Exact rational seconds preserve sound and subtitle edges.
Snapping is explicit for frame-sensitive graphics and [transitions](../packages/core/src/transitions.ts).
A fade follows its owning clip. A dissolve follows a shared cut. Invalid
neighbors, insufficient handles or short clips remain compiler errors.
No new project version, renderer state or separate language is needed.

For a reference-led edit, use [the editing guide](EDITING.md) to review
source windows and transcript rows. Capture observed choices such as a
two-frame lead, label styling and fade length in a typed function. Supply
content through `defineVideo` parameters and reuse local IDs with
`placeSequence`. Keep source observations separate from stylistic choices.
The [coffee example](../examples/video/coffee.sequence.ts) demonstrates a
single composition under two timings. The [revision test](../tests/integration/semantic-authoring.test.ts)
checks the compiled result for both.
