# Resolve semantic timing during authoring

OpenCut already had trusted TypeScript [parameter validation](../../packages/core/src/video-authoring.ts),
[scoped sequences](../../packages/core/src/video-sequence.ts), [narration](../../packages/core/src/narration.ts),
and [transcript cues](../../packages/core/src/transcript.ts). Indexed speech
picks already packed clips and preserved their word timings. Agents had to
find new indexes after insertions, translate cue-local times, handle leading
padding, and calculate source out points separately for every dependent layer.

The [new SDK](../ARCHITECTURE.md#semantic-timing) resolves a literal phrase against
reviewed alignment, then shares the output span across layers. Explicit
text and occurrence checks keep a creative choice visible in code. A source
event follows trim, speed and placement. A marker follows its authored
timeline frame. A named TypeScript variable can refer to either. A window
can start in one cue and end in another, even though a single phrase query
stays inside one alignment unit.

The [compiler](../../packages/core/src/video-compiler.ts) still receives ordinary
definition fields. Exact rational seconds preserve sound and subtitle edges.
Snapping is explicit for frame-sensitive graphics and [transitions](../../packages/core/src/transitions.ts).
A fade follows its owning clip. A dissolve follows a shared cut. Invalid
neighbors, insufficient handles or short clips remain compiler errors.
No new project version, renderer state or separate language is needed.

For a reference-led edit, use [the editing guide](../PRODUCT.md#from-rushes-to-a-first-cut) to review
source windows and transcript rows. Capture observed choices such as a
two-frame lead, label styling and fade length in a typed function. Supply
content through `defineVideo` parameters and reuse local IDs with
`placeSequence`. Keep source observations separate from stylistic choices.
The [coffee example](../../examples/video/coffee.sequence.ts) demonstrates a
single composition under two timings. The [revision test](../../tests/integration/semantic-authoring.test.ts)
checks the compiled result for both.
