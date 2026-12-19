# OpenCut agent context audit

The minimal repository root won the registered decision rule on one SDK authoring task. Both larger conditions improved the median by one point. The rule required two points and an improvement in the automated median. All nine submissions handled the runtime stress cases. Two minimal-context submissions failed the strict TypeScript build.

| Condition                                            | Available Markdown | Injected root | Automated scores /8 | Blind scores /2 | Totals /10 | Median |
| ---------------------------------------------------- | -----------------: | ------------: | ------------------- | --------------- | ---------- | -----: |
| A · full checkout guidance                           |        2,953,020 B |       1,624 B | 8, 8, 8             | 2, 2, 1         | 10, 10, 9  |     10 |
| B · domain root, shipped skill and eleven references |          437,462 B |         230 B | 8, 8, 8             | 2, 2, 2         | 10, 10, 10 |     10 |
| C · minimal repository root                          |               98 B |          98 B | 7, 7, 8             | 2, 2, 2         | 9, 9, 10   |      9 |

Scores within each row follow anonymous packet ID order. The byte columns measure on-disk availability and repository root injection separately. The runtime also supplied common host instructions and a catalog of five host skills in every condition. C had zero repository skills or extra Markdown. No worker opened a host skill.

## What the workers saw

All nine workers received their assigned root in the initial prompt, explicitly read it again, and inspected the implementation of `placeSequence`. All three A workers opened a line range of `docs/SDK.md`. Neither B nor C opened any guide. Neither skill entry point was opened in any trial. Only A’s catalog advertised the local web skill. The shipped editing skill lives under `skills/` and was available to A and B through ordinary file lookup.

Of the 256 baseline files, 254 received no explicit content read. In A, broad searches returned matching lines from ten docs, including the SDK guide. The other nine were AUDIO_MIX, BEAUTY, CLI, DIFFUSION_STUDIO, EDITING, GRAPHICS, README.zh-CN, SEMANTIC_AUTHORING and VIDEO_DEFINITIONS under `docs/`. A search may scan more files internally than it returns to the model. The per-file ledger distinguishes explicit reads, returned matches, injection, catalog advertising and files available in each run. [Exposure ledger](exposure.tsv)

The two failing C wrappers destructured optional `speed` and `volume` and explicitly forwarded `undefined`. Both earned both judge points and failed TypeScript with TS2379. A and B avoided this build failure. The A submission that lost a judge point inferred an 84,428-byte public return declaration. The judge scored its caller contract as difficult to read. B workers opened none of their extra guides, so these observations cannot identify a beneficial or harmful individual document. C’s 9/10 median left only one point of headroom, so even a perfect larger arm could not meet the registered threshold. Consent was present in all three roots and its independent effect was unmeasured. Three trials per arm on this task give no estimate of motion design, frontend or audio editing quality. [Individual scores and tool events](trials.json)

## Method

The [protocol](protocol.json) was published in chat before trial execution with SHA-256 `5c1ebfd9fc79a50e89a5e493e67c03cc04f5630e64af701a4dd70bc0611d4360`. The task asked for a reusable SDK insertion helper for a locally timed sequence containing footage, stills, titles, subtitles and audio. The eight probes tested strict public type consumption, source trims, still handling, fractional clocks and off-grid rejection, local references, word timing, nested gain and input ownership.

Three parentless commits were built from baseline `bb3da01a98b56369c1558e2c65d10269882964af`. All 698 non-Markdown Git entries, including modes and blob IDs, matched the baseline. A included the local pinned skill as found on disk. Each worker started from a separate clean clone with no remote or prior Git history. Condition assignment was shuffled. The workers used gpt-6-astra at medium effort, a common task prompt and the same source lookup tools. Dependencies were absent from all authoring clones. The evaluator separately built all submissions with the locked SDK, Node 24.12.0, pnpm 11.20.0 and strict TypeScript. The C snapshot intentionally omits a Markdown file embedded by the Rust skill executable. Only the submitted authoring modules were built in the grading stage. [Snapshot identities](snapshots.json)

The gpt-6.2-astra judge at medium effort received the task, two binary criteria and nine shuffled opaque packets containing only the added-file diff, emitted JavaScript and declaration. The judge received no condition key, test output, transcripts, branch names, commit hashes or worker notes. It made zero tool calls. TypeScript emits artifacts on type errors under the grading configuration, so a failed build could still earn independent runtime and judge points. A preliminary compiler invocation reported a harness-wide ambiguous project root; setting `rootDir` to the submission directory corrected the invocation before blind grading. No worker reran. [Blind packets](blind-artifacts.zip) · [Strict consumer](consumer.ts.txt) · [Runtime probes](probe.mjs)

Leak review covered initial instruction messages and the actual commands and returned output of each worker. No worker read a sibling checkout, earlier conversation or unavailable guide. The records retain session IDs, commands, exit codes and hashes of returned shell output for cross-checking local transcripts. The source examples and tests were intentionally available to all workers. This was a transcript audit, without OS-level file tracing.

## Inventory and enforcement

The [file inventory](files.tsv) records all 38 tracked Markdown files and the 218 Markdown files in the pinned local installation, with original byte size, SHA-256, remaining bytes, role and counts by class. No Cursor rule, nested repository AGENTS file or other tracked instruction entry point was present. Dependency installations, compiled copies, public website HTML, licenses and code saved as test data fall outside the authoring-text inventory.

The [claim index](claims.tsv.gz) addresses exact UTF-8 byte ranges in the baseline. It contains 24,531 source spans, including 20,499 prose spans. R marks a restatement of code, types or an interface. M marks a mechanically checkable requirement. J marks judgment or consent. Mixed spans carry multiple labels. E preserves historical measurements or provenance, N marks navigation and other non-claims, and X marks fenced examples. The review used model-assisted tagging, verified the output count and alignment per group, and manually reviewed every root and shipped-entry directive. The corpus-wide labels are triage. A label alone gives no proof that a corresponding implementation or test exists. [Root and shipped-entry dispositions](decisions.tsv)

| Change                                                                                                                                                                                                            | Executable evidence                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root reduced from 1,624 to 98 bytes. Consent and synthetic provenance remain.                                                                                                                                     | The CI workflow pins the toolchain and frozen installation. A [runner test](../../tests/integration/runner.test.ts) checks the actual worker PATH and source module identity. A [collection hook](../../scripts/test-retries.ts) rejects positive effective retries. A deliberate `--retry 1` failed before test execution.                                                         |
| Direct host imports and file-picker property calls in the review browser now fail lint.                                                                                                                           | [Preview lint boundary](../../eslint.config.js). A negative probe rejected both `node:fs/promises` and `window.showOpenFilePicker()`. The Rust router still owns review endpoints. This lint covers those source patterns.                                                                                                                                                          |
| The shipped entry shrank from 4,422 to 443 bytes. Help, native reference lookup and release packaging use one reference map.                                                                                      | [Reference registry](../../apps/cli/src/skill-references.json). Focused built CLI tests exercised all eleven references, installation, local edits and rejected paths.                                                                                                                                                                                                              |
| The recurring strict forwarding failure became a public type correction and a regression. The SDK’s repetitive card examples became one runnable definition.                                                      | [Placement implementation](../../packages/core/src/video-sequence.ts) · [Typed forwarding test](../../tests/integration/video-sequence.test.ts) · [Placed cards](../../examples/video/placed-cards.video.ts). CLI metadata inspection at frame 30 selected the intro logo. All nine original submissions passed all eight automated probes when replayed against the corrected SDK. |
| Architecture descriptions, test handoffs, named timing, ranking rules and the regional-color audit lost duplicated implementation details. The proposed regional report’s inline JSON became a synthetic fixture. | [Timing resolver](../../packages/core/src/named-timing.ts) · [Ranking implementation](../../packages/core/src/audio-ranking.ts) · [Regional example checks](../../tests/regional-color-example.test.ts). The latter validate time, geometry, coverage and neutral-gray arithmetic in the proposed example. Production regional color analysis remains a proposal.                   |

Across the original 38 tracked Markdown files, 65,888 bytes were removed, leaving 658,677. The local web skill and its lock entry were retired from repository discovery after all 218 files matched their inventoried hashes. The installed copy was moved intact outside the checkout. Public manuals, opt-in CLI skill installation, historical measurements and pending design specifications remain available. The production checkout therefore implements C’s default repository context while retaining on-demand product interfaces. The trial did not measure their independent value.

## Replaying the evidence

From the checkout containing this report, use the Node version in `.node-version`
and the pnpm version in `package.json`. Build the workspace packages so replay
uses matching JavaScript and type declarations.

```sh
pnpm install --frozen-lockfile
pnpm build:packages
python3 audits/agent-context/replay.py . --expect pass
```

To reproduce the scores from before the SDK fix, build the recorded baseline in
a separate checkout and run the same probe driver from this one.

```sh
baseline=$(mktemp -d)
git clone --quiet --no-hardlinks . "$baseline"
git -C "$baseline" switch --detach bb3da01a98b56369c1558e2c65d10269882964af
pnpm --dir "$baseline" install --frozen-lockfile
pnpm --dir "$baseline" build:packages
python3 audits/agent-context/replay.py "$baseline" --expect baseline
```

Each packet prints eight characters in protocol order. The first records strict
compilation and the next seven record runtime checks. The baseline replay succeeds
with `-+++++++` for packets `5bbf07ef` and `bd9a4314` and `++++++++` for the
other seven. The corrected SDK gives nine rows of `++++++++`. Replay checks the
saved submissions locally. The worker and judge scores remain the historical record.

To read the original wording behind an inventory label, run
`python3 audits/agent-context/claims.py docs/SDK.md --class M`. The reader
checks the baseline file hash before displaying the lines. For a third-party
guide, `git show bb3da01:skills-lock.json` identifies the pinned source and
revision. Pass the folder containing that skill’s `SKILL.md` to `--installed-root`.
The inventory’s
`remainingBytes` column records file sizes at audit close.

The final checkout passed 585 routine tests in 74 files, typechecking, lint, formatting, Rust formatting and skills-crate Clippy. The focused built skill suite passed all 16 selected tests. A local macOS release archive was extracted and its CLI returned the revised entry and all eleven reference files byte-for-byte. Scheduled media, browser and distribution suites were outside this local run.
