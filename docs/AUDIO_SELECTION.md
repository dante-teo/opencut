# Audio candidate selection

The internal `selectVerifiedAudio` function ranks freshly verified comparison evidence. It is read-only. A selected revision carries its definition, revision identity, ordered stages, sources and backends. Every outcome has `releaseApproved: false`. Listening and release decisions remain with the operator.

## Evidence and constraints

Supply one unchanged baseline and up to 16 candidate revisions. The comparison adapter must verify source and revision identities, render provenance, sample range, layout, timing and current comparison identity before constructing entries. The internal function accepts trusted entries only. It does not authenticate serialized comparison reports.

Use loudness-controlled evidence for comparative quality and absolute evidence for delivery constraints. Supply each candidate's uncertainty as the combined uncertainty of its measured difference from the baseline, in the metric's native unit. A baseline compared with itself has zero difference and zero propagated uncertainty. Omit a measure when its uncertainty cannot be established. Never convert unavailable evidence to zero.

Reference targets require an authorized, applicable reference with adequate coverage. Omit the target when material mismatch or low confidence prevents a meaningful comparison. Missing priority evidence excludes a candidate. Missing essential baseline evidence causes abstention. Invalid evaluations and incomparable revisions are excluded before scoring.

Hard constraints use inclusive `lte`, `gte` or `eq` bounds and matching absolute metric units. Contradictory bounds fail with `CONSTRAINT_CONFLICT`. Missing constraint evidence is a rejection. A measured baseline that fails a hard constraint can still provide a comparison anchor, but cannot win.

## Priority metrics

The [ranking implementation](../packages/core/src/audio-ranking.ts) defines each metric’s unit, direction, normalization span and treatment of uncertainty. The spans scale the score. Audibility and vocal preservation require listening evidence.

## CLI and SDK replay

Run `opencut audio select project.sequence.ts --request selection.json --json` or call `runAudioOperation('select', { definition, request })` with the same request. Set `version` to 1, `comparison` to the complete JSON result from `audio compare`, and `priorities` to an array such as `[{"metric":"clippedSamples","weight":3},{"metric":"waveformResidual","weight":1}]`. Use the same scope, definition parameters and baseline revision. Optional `constraints` add to the original comparison bounds. The combined limit is 64 distinct constraints. Set `minimumImprovement` to change the default threshold.

Selection repeats comparison, including independent renders and asset checks, within the original comparison limits. Allow at least those limits in the selection request. Keep all authorized inputs available. A changed identity or evidence report produces `STALE_INPUT`. Selection writes no revision or media output. Use `selectedRevision` to identify the exact existing definition and ordered settings for review.

Clipping and flat-sample counts use absolute PCM. Preservation measures use RMS-matched quality evidence. Delivery bounds prefer decoded measurements when present. Signed transient loss is scored by distance from zero so attack exaggeration cannot earn a benefit. For qualitative measurement uncertainty, the conservative margin is `(1 − confidence) × normalizationSpan`. Reference matching uses the lowest applicable row and metric confidence across both renders, requires at least 0.5 and excludes mismatched material. This margin is a scoring heuristic, not a statistical confidence interval. Stage changes count differing positions in the ordered processing chain, including additions and removals. Missing required evidence cannot earn points. Every decision leaves release approval with the operator.
