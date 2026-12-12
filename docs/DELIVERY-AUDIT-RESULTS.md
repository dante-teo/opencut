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

## Reproduction and results

Run the build and suites sequentially from the repository root with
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
