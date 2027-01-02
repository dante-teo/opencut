# Named timing: vertical fixture baseline

Before resolver changes, the focused semantic-authoring test compiled the synthetic
2160 × 3840, 60 fps definition with absolute fields and inspected declared frames
without reading media. In that fixture (not a minimum for hand-written TS), extending
30 to 120 author frames at 30 fps required changing six values: dialogue duration
60 → 240, scene and prop starts 60 → 240, landing 90 → 270, hit 88 → 268,
outro 120 → 300. Inspection found scene, prop and hit active at both respective
hit frames; fixed stayed at 10. Shortening the prop label, changing bed gain and
replacing the outro label each needed one field and retained the base inspection
and outro start. All eight baseline focused tests passed, including coffee.

## Outstanding scheduled evidence

No export, decoded comparison, cache counts, preview latency or performance
measurements here. See task 3 for render comparisons, task 4 for patch impact
and task 7 for final verification. Real media, browser and end-to-end checks
remain scheduled only.

## Authoring contract

The [vertical definition](../examples/video/vertical.sequence.ts) places clips and
markers with two frame clocks. The [SDK example](SDK.md#named-timeline-events)
shows how to reference a clip boundary with `timingRef` and use `span` for
a caption. In the vertical example, `scene.start(15)` places the landing
15 author frames after the scene starts. At 30 fps that is half a second.
The hit uses `landing.marker(-2)` on the 60 fps delivery clock, so it
leads the landing by two delivery frames. Changing the dialogue duration
moves all three events together. Inspect the base revision with
`opencut timeline inspect examples/video/vertical.sequence.ts --metadata-only --frame 88 --json`.
The [resolver](https://github.com/dante-teo/opencut/blob/main/packages/core/src/named-timing.ts) defines the constraints.
[Revision tests](https://github.com/dante-teo/opencut/blob/main/tests/integration/semantic-authoring.test.ts) exercise them.
