# Task 1: CLI, authoring and media lifecycle checks

Audit base: `85541e8`. No production changes or test relocations. Twelve local cases were added in `tests/integration/lifecycle.test.ts`.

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
