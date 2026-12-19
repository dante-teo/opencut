# Export progress and delivery audit verification

Tested on the OpenCut 1.7.1 checkout at `75199b2` with local changes,
Node 24.12.0 and pnpm 11.20.0. All inputs were synthetic. The production
project and private media were not used.

## Implementation

- `packages/media/src/export-estimate.ts`, `render-progress.ts` and
  `render.ts` attach one estimator to the existing outer render observer.
  The renderer supplies geometry, resolved encoder, scheduled spans and
  verified completions. Each retry starts a new observer. Only publication
  triggers ready. Existing render receipts, cache keys, worker cancellation
  and progress timeouts are unchanged.
- `apps/cli/src/commands.ts`, `index.ts`, `video.ts`, `render-progress.ts`
  and `audit.ts` handle routing, retry numbering, terminal output and JSON
  streams. Render progress additions preserve the previous stage fields.
- `packages/core/src/video-audit.ts` checks fingerprint and revision
  evidence, resolves cue and cut context, classifies findings and publishes
  optional review marks. It shares the delivery schema from
  `video-export-dialogue.ts`.
- `packages/media/src/audit-audio.ts` uses the existing sample planner,
  audio filter graph and native FFT matcher. `audit-picture.ts` analyzes a
  stream of small rasters against the native presentation index.
  There are no new dependencies or browser editing controls.

## Audit output baseline

Before the formatter refactor, the text command filtered all passing findings,
sorted the remaining findings with failures first and printed up to 16 after
three summary lines. For 10,000 non-passing findings, the filtered array held
10,000 references before truncation. This is a count from the implementation,
not a runtime benchmark.

`apps/cli/src/audit-output.ts` now keeps at most 16 failures and 16 other
non-passing findings during selection. It preserves input order within each
group and stops at the sixteenth failure. JSON output still includes every
finding in its original order. The historical results below predate this
change.

## Pre-change measurements and output comparisons

The recorded synthetic runs below provide the historical baseline. On the
M1 Max, the 600-frame 4K audit took 6.47 seconds and reached 238,092,288
bytes of maximum RSS. The separate process-tree sampling run took 7.05
seconds and reached 343,776 KiB of summed RSS. Compare each measurement
only with a repeat using the same collection method.

For CLI comparisons, retain stdout, stderr and exit status separately.
The clean 180-frame JSON result reports `pass`, six passing findings and
two verified cues. The damaged input reports `fail`, six warnings, one
failure and one inconclusive finding. The impact is 2,400 samples late.
The progress example records encoding, verification and ready in order.
Compare progress stages and frame counts separately from elapsed-time
estimates. The text formatter regression compares every line with the
previous selection algorithm, including tied findings and truncation.

### Offline verification

The host measured baseline `061524ea117019df77f6a2b72b7b55e591fe2b87`
and candidate `7aeaccf4bd91ebaa4fb0d7d6859375c83d2690c4` before this
documentation update. Each pair gives the baseline time first and the
candidate time second. Build times include dependency staging. The host
recorded one run per tree. Both builds passed and every check exited 0.

- Build took 141,470 ms and 142,451 ms.
- `pnpm format:check` took 6,600 ms and 6,182 ms.
- `pnpm lint` took 4,845 ms and 4,323 ms.
- `pnpm typecheck` took 25,090 ms and 23,858 ms.
- `pnpm test` took 46,338 ms and 39,482 ms.
- `opencut --help` took 49 ms and 51 ms.
- `opencut --version` took 48 ms and 49 ms.

Both CLI probes produced identical stdout and stderr hashes across the two
builds. The shared SHA-256 values were:

- `--help` stdout `340cfd71e803080b104495c68453e8d0d1e099acc3bb2e5547730cbc73b4bb08`
- `--version` stdout `4f5ba6a3e380bf810cc968b58d30a8d7163eafe9e2fb1ad19bdc6d9d64a1e549`
- Both probes' empty stderr `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`

The passing candidate supersedes the earlier formatting failure. The CLI
probes cover help and version only. The separate synthetic checks cover five
formatter cases and 66 sampling comparisons. A single run per tree cannot
establish a speedup. End-to-end media command equivalence and revised render
throughput remain unverified.

The following audit records the implementation boundaries examined and the
reasons for retaining existing behavior. The candidate manifest identifies
OpenCut 1.10.0. The historical 1.7.1 measurements below belong to a separate
checkout. The host results above apply to the identified candidate tree.

### Production and tooling audit

- `apps/cli/src/commands.ts` derives allowed flags from usage strings and
  shared option groups. Keep command registration there so help and argument
  validation use the same declarations. The audit formatter only selects
  text lines. The command retains JSON serialization and strict exit handling.
- `packages/core/src/index.ts` exposes project validation, rational time,
  timeline evaluation, inspection, audio and subtitle operations. The Node
  entry point `video.ts` adds compilation, cache management, packaging,
  revision checks and delivery reports. Keep both export surfaces stable.
  Moving file operations into the project API would couple timeline consumers
  to the Node workflow.
- `video-live.ts` records media, font and graphic dependencies during
  evaluation and defers resolved compilation until requested. Its thumbnail
  and waveform descriptors contain local paths. Keep those descriptors inside
  the preview service and preserve cancellation during resolution.
- `tests/reference-motion/examples.mjs` builds scenes and timed captions from
  shared constructors. The caption offsets use the source trim and 30 fps
  canvas. See [regeneration instructions](../examples/motion/README.md#regenerate-the-comparison-examples)
  before editing generated timing.
- In the audited 1.10.0 checkout, both `typecheck` and `test` built workspace
  packages. The default test command built the CLI and ran Vitest. In the
  [current test workflow](INSTALL.md#running-tests), `pnpm test` builds only
  the Rust kernel addon before running Vitest. Use `pnpm test:e2e` for the
  built CLI. Fixture, conformance, native media, consistency and browser
  checks still require separate results.

### Synthetic fixtures, conformance and packaging

- `scripts/fixtures.ts` generates moving patterns and tones with aligned
  flashes and pulses. Generation requires a new directory and refuses
  existing paths. Validation can run independently with ffprobe. Keep the
  two modes separate so validation never regenerates inputs.
- `scripts/conformance.ts` redirects fixtures, example definitions, cache
  and temporary files into a per-run workspace. It runs ten integration
  files serially and records measurements outside that workspace. Empty
  runs, failures, pending tests and cleanup errors fail the report. Skips
  remain visible. Keep serial execution until concurrent runs can isolate
  resource measurements as well as files.
- `scripts/release/pack.mjs` checks the host and version, sorts archive
  entries, fixes the archive timestamp and preserves worker permissions.
  Archive, formula and checksum writes refuse existing destinations. They
  occur separately, so an interrupted run can leave partial output. Inspect
  that output before retrying in a fresh directory. No release was built.
- `packages/media/src/index.ts` exposes timeline execution, source identity,
  cancellation, budget accounting and decoded verification through existing
  exports. Keep these interfaces stable for core and CLI callers. The media
  implementation owns process execution and core owns render planning.
- `tests/integration/live-preview.browser.spec.ts` distinguishes a successful
  build from a frame displayed by a connected viewer. Its copy-context test
  substitutes a clipboard and checks generation and frame. Preserve both
  identifiers so feedback refers to the picture the viewer actually saw.
  This is a review of the test contract. The offline checks do not establish
  a browser run.

### Media execution and public interfaces

- `packages/sdk/src/index.ts` forwards the core SDK and selected media
  operations, errors and types. Keep this entry point as a thin public API.
  Wrapping errors here could change their identity for callers that handle
  cancellation, encoder probe failures or source changes.
- `packages/media/src/process.ts` tracks child processes and stops work on
  cancellation, timeout or a failed output callback. It checks cancellation
  again after registering the listener to cover an abort during startup.
  Keep this check alongside process creation. Moving it to CLI validation
  would leave the startup race open.
- The media runner refreshes the timeout on FFmpeg stdout when progress is
  enabled. It retains the last 4,096 diagnostic characters in failure
  messages and preserves the cause. Keep progress handling separate from
  the CLI display so JSON and terminal consumers share cancellation and
  error behavior. Output activity alone cannot prove frame advancement.

### Live Preview and recording

- `native/live-preview/src/session.rs` replaces queued requests from the
  same client while retaining other clients' requests. Window reuse checks
  the revision, requested frame and available playback lead. Adaptive
  playback can advance with one cached frame. Other clients require enough
  lead for playback, capped at the timeline end. Preserve these separate
  policies to avoid invalidating useful windows at short joins.
- The session suppresses speculative window warming during recording and
  review. A full review render is exempt from interactive preemption.
  Cached delivery also waits when the candidate is still being verified
  and has yet to become the last good generation. Keep scheduling and
  revision checks together in the native service.
- `apps/preview-web/src/app.ts` and `packages/core/src/video-review.ts`
  register video frame callbacks for their respective players. Keep player
  presentation local to each surface. The live session reports the latest
  successful build separately from viewer presentation. A build completing
  alone cannot establish which frame a person saw. Keep playback,
  navigation, selection and feedback copying in the browser and project
  edits in the CLI and declarative definitions.
- `apps/cli/src/live-recording.ts` validates newline-delimited capture
  marks before recording. A hold must be finite and between 0.1 and 30
  seconds. An optional frame must be a nonnegative safe integer. The
  recorder orders captures within the requested interval, falls back to
  a screenshot when none arrive and reuses decoded JPEG bytes until the
  selected capture changes. Preserve the fallback for static views and
  the revision identifiers in JSON events.
- Recording rejects an existing output path, opens the intermediate image
  stream exclusively and combines command cancellation with child failure.
  Keep file handling and encoder invocation in the CLI. The initial output
  check alone cannot guarantee exclusive publication if another process
  creates the destination during recording.

### Build and verification boundaries

The root manifest pins pnpm 11.20.0 and requires Node 24.12.0 or later
within Node 24. The recursive build covers workspace packages. Type checking
also checks `tsconfig.tools.json`. Lint treats warnings as errors and the
format check uses Prettier without rewriting files. Keep these checks
independent so a passing build cannot mask a failed quality check.

The consistency script rebuilds before running definition and watch tests.
The media script builds packages and the CLI before running native specs.
The Live Preview script invokes the browser integration file directly.
These commands exercise different prerequisites and failure modes. Their
results cannot be inferred from the default Vitest run. The supplied host
record contains no separate candidate results for those suites, fixture
validation, conformance or release packaging.

The review covers the entry points, implementation excerpts and scripts
identified here. Workflow configuration and the ESLint configuration were
unavailable for inspection. File-by-file coverage of the remaining modules
and browser animation equivalence are unverified. The measured checks do
not establish CI scheduling behavior or render and preview latency.

### Render planning and example comparisons

The recorded 600-frame software encode completed publication in 3.727 seconds.
The historical suite counts below cover fixture validation, core behavior,
native media, conformance, consistency and Live Preview. They describe the
original checkout and cannot establish the performance of the revised code.

The previous cut sampler filtered the sorted unique request list for every
layer. For 10,000 unique requested frames and 100 layers that means 1,000,000
frame predicate evaluations. The indexed sampler locates both boundaries
with binary search and copies the matching positions. Requests containing
NaN retain the original filter behavior. These are algorithmic counts.

Storage estimation previously flattened transition layers and copied the
visual layer list before counting transformed frames. It now visits each
layer directly and skips that traversal when no picture frames need rebuilding.
Compare the delivery estimate, every component and peak scratch bytes for
cached, uncached and fully reused plans.

For the synthetic [motion examples](../examples/motion/README.md), compare
Bloom at 120 frames, Kinetic studies at 144 frames and Foundry at 216 frames.
Check the frame-70 crossing separately from the encoded outputs. Foundry
retains its two render passes and seeded 48 kHz stereo score. These frame
counts are expected values derived from the definitions. No new render or
pixel comparison was performed in the isolated worker.

## Reproduction and results

The commands below record the original audit. The current
[test suites](INSTALL.md#running-tests) separate end-to-end tests from
`pnpm test` and avoid repeating native specs in daily CI.

To reproduce the audit, run the build and suites sequentially from the repository root with
[the synthetic fixtures](README.md) available. The media and conformance
commands rebuild packages, so let each finish before starting the next.

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm fixtures:validate
pnpm test:fixtures
pnpm test
pnpm test:media
pnpm test:conformance
pnpm test:consistency
pnpm test:live-preview
git diff --check
git diff --cached --check
```

The build, type checks, lint, formatting and diff checks passed. All five
synthetic inputs validated. Suite counts overlap, so read each row separately.

| Suite                          | Passed | Skipped |
| ------------------------------ | -----: | ------: |
| Fixture validation             |      1 |       0 |
| Unit tests across 57 files     |    522 |       0 |
| Native media, initial full run |    248 |      12 |
| Conformance                    |     70 |       1 |
| Consistency                    |     14 |       0 |
| Live Preview                   |     14 |       0 |

One native dialogue test needs an explicit browser path. With the installed
Playwright Chromium, the parent test and its audio switching and looping
subtest both passed. Only the subtest adds coverage to the initial run.

```sh
export OPENCUT_LIVE_BROWSER_PATH="$(node --input-type=module -e 'import { chromium } from "playwright-core"; console.log(chromium.executablePath())')"
test -x "$OPENCUT_LIVE_BROWSER_PATH" && node --import tsx --test \
  --test-name-pattern='dialogue review' tests/integration/video-export-review.native.spec.ts
```

That leaves 249 native passes and 11 skips. Nine require optional beauty
models, runtimes or fixtures. One checks Linux process cleanup. The host
lacks VideoToolbox temporal denoising at 640×360, which also accounts for
the conformance skip. No suite reported a failure in the full run.

### Regression coverage

To focus on the fixes after building, run

```sh
node --import tsx --test tests/integration/video-audit.native.spec.ts \
  tests/integration/video-picture-revision.native.spec.ts
```

- A picture revision reports completion only after final publication.
  Replacing a verified staging file prevents publication and a false
  `ready` event.
- Later browser clips can use timing from the first uncached capture.
  The estimator tests use a synthetic clock to check this behavior.
- A delayed repeating tone can match at several offsets. The audit leaves
  timing inconclusive. A distinct noise signal delayed by 50 ms measures
  +2400 samples at 48 kHz.
- A silent excerpt excludes clips outside its mapped window and unselected
  music when deciding whether missing audio is a failure.

One earlier focused run reported an extra changed range for a caption-only
edit. The focused rerun and full native suite both passed. The cause remains
unknown.

The CLI fixture in `tests/integration/video-audit.native.spec.ts` exercises render,
cache reuse, retries, actual AAC audio, repeated signals, interference,
retiming, VFR, cuts, missing references, review marks and cancellation.
The fixture uses seeded noise for the speech and effect signals.

### Recorded progress

For a 600-frame 1920×1080 60 fps software encode, these are selected fields
from real stderr records. At 1.678 seconds the prediction was two seconds.
Publication completed at 3.727 seconds. This single sample cannot establish
accuracy on other renderers.

```json
[
  {
    "event": "progress",
    "stage": "encoding",
    "attempt": 1,
    "processedFrames": 220,
    "totalFrames": 600,
    "percent": 36.666666666666664,
    "estimateScope": "stage",
    "remainingSeconds": 1.8600323496363638,
    "overall": {
      "percent": 37.5,
      "estimatedRemainingSeconds": 2,
      "confidence": "medium",
      "reason": null,
      "bottleneck": "video-encoding",
      "bottleneckEvidence": "inferred"
    }
  },
  {
    "event": "progress",
    "stage": "verification",
    "percent": 100,
    "overall": { "percent": 99, "estimatedRemainingSeconds": null }
  },
  {
    "event": "progress",
    "stage": "ready",
    "overall": { "percent": 100, "estimatedRemainingSeconds": 0 }
  }
]
```

### Recorded audits

The clean 320×180, 60 fps, 180-frame MP4 matched all four evidence
categories. The effect at frame 45 had direct correlation 0.4722.
Subtracting the other stem raised it to 0.9564 with zero offset.
A separately rendered late version measured +2400 samples after the
same procedure, with correlation 0.9574.

```json
{
  "auditVersion": 1,
  "status": "pass",
  "coverage": {
    "decodedFrames": 180,
    "eligibleCues": 2,
    "verifiedCues": 2,
    "secondaryAttempts": 1
  },
  "summary": {
    "pass": 6,
    "warning": 0,
    "fail": 0,
    "inconclusive": 0,
    "skipped": 0
  }
}
```

A second, deliberately damaged 180-frame file had injected black frames
[90,96), white frames [110,116), and 50 ms of audio delay. The audit
flagged both spans and the join at frame 90. This external re-encode had
no matching receipt. Timing is relative to the supplied definition.
The generated marks were successfully consumed by `review export`.

```json
{
  "auditVersion": 1,
  "status": "fail",
  "summary": {
    "pass": 4,
    "warning": 6,
    "fail": 1,
    "inconclusive": 1,
    "skipped": 0
  },
  "findings": [
    {
      "id": "audio-cue-timing:impact",
      "reason": "late",
      "expectedFrame": 45,
      "observedFrame": 48,
      "offsetSamples": 2400,
      "offsetMilliseconds": 50,
      "confidence": "high"
    }
  ]
}
```

### High-resolution measurement

Apple M1 Max, 10 CPU cores, 32 GiB RAM, macOS 27.2.1.
A 10-second 3840×2160 H.264 test pattern at 60 fps was remuxed with the
synthetic overlapping mix and padded to ten seconds with AAC at 48 kHz.

```sh
/usr/bin/time -l node apps/cli/dist/index.js review audit benchmark.mp4 \
  --definition benchmark.video.ts --json >bench.json 2>time.log
```

All 600 frames and 480,000 audio samples were decoded. Both eligible cues
matched, one after secondary analysis. One muted clip was skipped. The
external definition was unverified and overall status was inconclusive.
Elapsed time was 6.47 s with 238,092,288 bytes maximum RSS reported by
time. A separate run sampling the CLI and descendants with `ps` roughly
every 50 ms took 7.05 s and peaked at 343,776 KiB summed RSS. Sampling
can miss short peaks and count shared pages more than once.

The audit checks technical evidence. It cannot judge speech or aesthetics,
infer the meaning of arbitrary animation, or prove segment order from a
visual jump. Browser subrenderers share capture timing. This benchmark
does not measure a full-length Three.js workload. For usage, thresholds,
coverage limits and exit codes see [CLI](CLI.md#delivery-audit) and
[review workflow](REVIEW.md#audit-a-delivery-and-retest-a-finding).
