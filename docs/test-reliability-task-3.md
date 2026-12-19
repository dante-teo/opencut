# Task 3: integrated reliability audit

## Inventory and decisions

[Runner checks](../tests/integration/runner.test.ts) exercise test discovery,
daily partitions, CPU limits and child exit status. Earlier local measurements
are in [task 1](TASK-1-TEST-LIFECYCLES.md) and [task 2](test-reliability-task-2.md).

## Local evidence

Node 24.12.0, pnpm 11.20.0, `pnpm install --frozen-lockfile`; exported `CARGO_PROFILE_RELEASE_OPT_LEVEL=0` as in Linux core. No retry or timeout changes.

- Linux workflow hygiene passed (no alternate tracked lockfiles or tracked generated fixtures; generated probe ignored). `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked` (62 passed), `pnpm lint`, `pnpm typecheck` and `pnpm format:check` passed.
- `pnpm test runner.test.ts subtitles.test.ts`: 16 passed in two files, 2.42 s.
- Before task 3, `pnpm test` passed 472 in 58 files. Initial kernel compilation 49.56 s, Vitest 10.16 s alongside Rust checks; warmed kernel 0.11 s, Vitest 8.18 s.
- Three consecutive `pnpm test` runs with six workers passed 474 in 59 files each, zero failures: Vitest 3.95, 4.60 and 5.90 s; kernel preparation 0.06, 0.06 and 0.05 s. `pnpm test --maxWorkers=1` also passed all 474, 55.11 s plus 0.05 s preparation. Serial execution lost file overlap and spent 30.83 s importing modules; keep parallel defaults. No warmed default slowdown observed on this ten-way host. These samples do not establish a speed guarantee or cross-machine equivalence.

## Outstanding scheduled evidence

No external compatibility, built end-to-end, real media, browser, serial conformance, hardware, distribution, performance or exhaustive qualification was run or triggered here. Selection and substitute results are not evidence of those workflows passing.

## Review repairs

The initial caps raised concurrency on small hosts. Both native entry points now share one launcher and use the same CPU-aware calculation as Vitest run. Five simulated CPU counts cover the floor and ceilings. The inventory test checks the release workflow command order and both launcher selections. Two disposable synthetic CLI cases verify passing and failing exit codes without media tools.

The full-run counts above predate these seven additional cases. After frozen installation, `pnpm test runner.test.ts subtitles.test.ts` passed 23 cases in 2.72 s and adding `--maxWorkers=1` passed 23 in 1.86 s. The first cold kernel build outlasted the shell guard before Vitest started; compilation completed on the next invocation. Combined verification remains separate from these focused results.
