# Audio candidate selection

The internal `selectVerifiedAudio` function ranks freshly verified comparison evidence. It is read-only. A selected revision carries its definition, revision identity, ordered stages, sources and backends. Every outcome has `releaseApproved: false`. Listening and release decisions remain with the operator.

## Evidence and constraints

Supply one unchanged baseline and up to 16 candidate revisions. The comparison adapter must verify source and revision identities, render provenance, sample range, layout, timing and current comparison identity before constructing entries. The internal function accepts trusted entries only. It does not authenticate serialized comparison reports.

Use loudness-controlled evidence for comparative quality and absolute evidence for delivery constraints. Supply each candidate's uncertainty as the combined uncertainty of its measured difference from the baseline, in the metric's native unit. A baseline compared with itself has zero difference and zero propagated uncertainty. Omit a measure when its uncertainty cannot be established. Never convert unavailable evidence to zero.

Reference targets require an authorized, applicable reference with adequate coverage. Omit the target when material mismatch or low confidence prevents a meaningful comparison. Missing priority evidence excludes a candidate. Missing essential baseline evidence causes abstention. Invalid evaluations and incomparable revisions are excluded before scoring.

Hard constraints use inclusive `lte`, `gte` or `eq` bounds and matching absolute metric units. Contradictory bounds fail with `CONSTRAINT_CONFLICT`. Missing constraint evidence is a rejection. A measured baseline that fails a hard constraint can still provide a comparison anchor, but cannot win.

## Priority metrics

| Metric                                                                 | Unit  | Favorable direction | Normalization span |
| ---------------------------------------------------------------------- | ----- | ------------------- | -----------------: |
| clippedSamples, flatSamples                                            | count | Lower               |                100 |
| spectralLoss, worstActiveLoss                                          | dB    | Lower               |                  3 |
| transientLoss                                                          | dB    | Closer to zero      |                  3 |
| lostActiveFraction                                                     | ratio | Lower               |                0.1 |
| waveformResidual, distortionResidual, worstActiveResidual, maximumJump | ratio | Lower               |                0.2 |
| quietResidual                                                          | dBFS  | Lower               |                  6 |
| integratedLufs                                                         | LUFS  | Closer to reference |                  6 |
| loudnessRangeLu                                                        | LU    | Closer to reference |                  4 |
| crestFactorDb                                                          | dB    | Closer to reference |                  4 |

These spans are scoring scales. They do not establish audibility or perceptual quality. A reference level match alone cannot demonstrate vocal preservation or artifact safety.

## Decision rules

Choose at least one unique metric with a positive finite weight. Weights are normalized to sum to one in metric-name order. For lower-is-better metrics, subtract the candidate reading from the baseline reading. For target metrics, subtract candidate absolute target error from baseline absolute target error.

Shrink each signed difference toward zero by its uncertainty, divide by its normalization span and clamp to the interval from −1 to 1. Multiply by normalized weight and sum the contributions. The unchanged baseline scores zero. Negative raw differences appear in `tradeoffs`, including changes within uncertainty.

The propagated score uncertainty is the weighted sum of each difference uncertainty divided by its span, capped at one per criterion. The minimum meaningful improvement defaults to 0.05 and accepts values from 0 to 1. A challenger must strictly exceed both the minimum and its propagated uncertainty to displace an eligible baseline.

Sort by descending score, then ascending candidate ID. Form each tie group against its highest-scoring remaining member using the sum of both score uncertainties. Within a group prefer the eligible baseline, then fewer changed stages, then ascending candidate ID using JavaScript string ordering. If the winning challenger lacks meaningful improvement, retain the eligible baseline. If no eligible revision remains, abstain.

Selection uses bounded in-memory ranking with at most 17 rows and 64 constraints. Comparison rendering, hashing and evidence verification have separate costs. The selection identity incorporates the comparison identity, effective bounds, ordered priorities, threshold, ranking and chosen revision.

## CLI and SDK replay

Run `opencut audio select project.video.ts --request selection.json --json` or call `runAudioOperation('select', { definition, request })` with the same request. Set `version` to 1, `comparison` to the complete JSON result from `audio compare`, and `priorities` to an array such as `[{"metric":"clippedSamples","weight":3},{"metric":"waveformResidual","weight":1}]`. Use the same scope, definition parameters and baseline revision. Optional `constraints` add to the original comparison bounds. The combined limit is 64 distinct constraints. Set `minimumImprovement` to change the default threshold.

Selection repeats comparison, including independent renders and asset checks, within the original comparison limits. Allow at least those limits in the selection request. Keep all authorized inputs available. A changed identity or evidence report produces `STALE_INPUT`. Selection writes no revision or media output. Use `selectedRevision` to identify the exact existing definition and ordered settings for review.

Clipping and flat-sample counts use absolute PCM. Preservation measures use RMS-matched quality evidence. Delivery bounds prefer decoded measurements when present. Signed transient loss is scored by distance from zero so attack exaggeration cannot earn a benefit. For qualitative measurement uncertainty, the conservative margin is `(1 − confidence) × normalizationSpan`. Reference matching uses the lowest applicable row and metric confidence across both renders, requires at least 0.5 and excludes mismatched material. This margin is a scoring heuristic, not a statistical confidence interval. Stage changes count differing positions in the ordered processing chain, including additions and removals. Missing required evidence cannot earn points. Every decision leaves release approval with the operator.
