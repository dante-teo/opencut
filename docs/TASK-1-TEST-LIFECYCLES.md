# Task 1: CLI, authoring and media lifecycle checks

Audit base: `85541e8`. No production changes or test relocations. Twelve local cases were added in `tests/integration/lifecycle.test.ts`.

- Compiling progress preceded actual entry into synchronous batch authoring. An owned marker now gates abort. Only the hung variant may enter compilation; both variants must report cancellation and the output directory must be empty. Packaging uses the same handshake and checks the original abort reason. Opening a stuck worker's gate during cleanup cannot satisfy the cancellation assertion.
- Dialogue probe lifetime and CLI timeout used to compete. The substitute now reports the requested probe phase and waits on its owner pipe. The test sends SIGINT or SIGTERM and checks exit 130 or 143 and the cancellation response. The decoder now reports from inside the substitute, stays blocked, and reports close through the preload. The CLI must exit 143 with no PNG. The download substitute similarly holds its partial response for cancellation.
- Watch attempt counts and sleeps could miss updates or expire during slow builds. Status callbacks and CLI lines wake predicates over retained generations and diagnostics. Supersession still waits for actual entry into the stalled build. Recovery, pinned revisions, export release, snapshot removal and SIGINT cleanup assertions remain.
- CLI interruption scenarios now distinguish readiness, signalling and drained child closure. The media-engine echo must receive the complete expected bytes, not merely a first chunk. File and PID sampling remains where the observable state is outside the process; elapsed time alone never indicates success. Native recipe deadlines and memory limits remain product assertions. The existing fake-clock process tests, audio signal comparisons and SDK authoring worker-entry checks were retained.

- Engine owner EOF now gets a bounded opportunity to reap codecs. If inherited pipes remain open, cleanup signals the detached fixture group and waits for close, retaining the readiness error even on cleanup failure. Fake-clock cases cover graceful shutdown, fallback after engine exit and a stuck pipe.
- Browser progress precedes rasterization. Both cancellation paths now wait for a console marker from inside the stalled component and require browser server closure and no MP4. A controlled substitute verifies the probe without launching a browser.

## Focused local evidence

Node 24.12.0, pnpm 11.20.0, `pnpm install --frozen-lockfile`. `pnpm typecheck`, changed-file ESLint with `--max-warnings 0` and Prettier checks passed.

```bash
CARGO_PROFILE_RELEASE_OPT_LEVEL=0 pnpm test \
  tests/integration/{lifecycle,semantic-authoring,narration,command-policy}.test.ts \
  packages/media/src/{process,recipe-process,dialogue-model}.test.ts \
  packages/core/src/audio.test.ts
```

66 tests in 8 files passed after review (2.29 s Vitest, warm kernel build 0.10 s; initial repair kernel compilation 1m08s). Controlled children, a fake clock and isolated markers exercise delayed and split readiness, generation changes, exit before readiness, missing signals, delayed or absent close, timer/listener removal and failure-only release. These are not end-to-end results.

## Handoff to task 3

Combined inventory checks, lightweight CI checks and repeated default-suite runs at different worker counts remain with task 3. Scheduled execution of the modified built CLI/SDK and native specifications, including real media and browser scenarios, is **outstanding**. No scheduled, external compatibility, conformance or exhaustive runs were started locally.
