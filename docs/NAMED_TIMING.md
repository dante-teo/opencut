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

See [vertical.video.ts](../examples/video/vertical.video.ts). Import `resolveTiming`
from `@opencut/sdk` and supply `{ authorRate, deliveryRate, entries }`. Both rates
accept integer fps or `{ numerator, denominator }`; delivery must match canvas.
Use unique project IDs. Entries can refer forward or backward:

- `{ id, start, end, duration }` needs any two constraints. All three must agree.
  Duration is `{ frames, clock }`, positive and measured on the timeline after speed.
- `{ id, name, marker }` defines an event. Start, end and marker points are
  `{ fixed: frame, clock }` or `{ anchor: id, boundary, offset, clock }`.
  Boundary is `start` or `end` for clips and `marker` for events. Offset defaults
  to zero. A positive offset from an end leaves a gap; negative allows overlap
  (use separate layers or legal transitions). Normal track rules still apply.
- `clock` is `author` or `delivery` for that frame count only. Clips retain exact
  seconds; inspection reports half-open delivery ranges rounded up at each edge.
  Markers snap up before dependents use them. Each start, end and marker is a separate
  dependency node. A marker can depend on a scene start and drive that scene's
  end. Cycles, negative time and empty spans are invalid.

`create4K60Delivery` scales delivery counts and retains the approved marker
snapping grid (`markerRate`). React `propSpans` keep their logical boundaries;
`fragments` lists the additional compiled clip IDs. Both fields are generated
by OpenCut. Detached snapshots must keep positions and placements consistent
with the graph or project validation fails.

Spread `clip(id)` into text or still clips. For normal-speed media starting at
source zero use its `id`, `at` and `sourceOut: duration`. Pass `markers` and
`timing: graph` from the result into the definition. Compilation rechecks the
placements against the graph. Unrelated absolute clips need no entry. Inspect
`result.timing` or run `opencut timeline inspect examples/video/vertical.video.ts
--metadata-only --frame 88 --json` to see `timing.entries` (including fixed
constraints) and `timing.positions` sorted by ID. The dialogue revision now
changes just the author duration; downstream values follow automatically.
