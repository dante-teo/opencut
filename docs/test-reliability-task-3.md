# Task 3: integrated reliability audit

## Inventory and decisions

Compared `git ls-tree -r --name-only 85541e8` with tracked paths and new tests. No test file removed or moved. The 56 source files became 59: [task 1](TASK-1-TEST-LIFECYCLES.md) added 12 lifecycle cases, [task 2](test-reliability-task-2.md) added four scrub cases, and this task added nine runner cases. The prerequisite records describe marker and closure races, delayed callbacks, partial fixture publication, cleanup and the retained behavioral assertions. Task 2 also added two independent Python fixture tests outside Vitest and exercised the Rust watcher gate.

The ten built e2e files remain separate. All 37 integration native files remain in standalone media: 27 daily remainder plus ten serial conformance, with fixture validation and packaged browser specs separate. The runner tests evaluate both discovery modes and compare the sorted daily concatenation (including duplicates) against the standalone glob. A substituted child verifies arguments, success, nonzero exit, signal and spawn error. Release workflow order and triggers are unchanged. Conformance already creates private fixture, example, cache, temp and report paths, cleans scratch in finally and fails on execution issues, empty results, failures or todos.

CPU-derived unconstrained file counts can multiply source transformations, child processes and codec memory. Keep one worker on one- and two-CPU hosts, otherwise reserve one CPU as both pinned runners do. Limit source workers to six and built and native file fan-out to two; keep measured conformance serial. No change to intra-test concurrency or production behavior. Local review covered timers, environment mutation and fixture ownership: frame, model and render tests have per-test directories and teardown, live disk uses explicit timestamps and finally cleanup, and process and transform tests control timers. The two adversarial subtitle inputs checked regex work with a wall clock that included time off CPU. Keep the same 1.5-second budget as thread CPU time for synchronous parsing, with unchanged input sizes and result/error assertions. This still depends on CPU speed for extreme cases; it is not a latency benchmark. Browser cadence, native recipe and resource contracts remain separate.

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
